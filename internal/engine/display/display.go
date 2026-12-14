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

// Text from the control plane, or a peer through it, passes through here before it is
// printed, logged or stored: nothing raw from outside reaches a terminal or a log line.
package display

import (
	"fmt"
	"reflect"
	"strings"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const MaxLine = 1024

func Sanitize(s string, maxBytes int) string {
	var b strings.Builder
	rs := []rune(s)
	for i := 0; i < len(rs); i++ {
		r := rs[i]
		switch {
		case r == 0x1b && i+1 < len(rs) && rs[i+1] == '[', r == 0x9b:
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
			if i+1 < len(rs) {
				i++
			}
		default:
			b.WriteRune(r)
		}
	}
	return wire.SanitizeText(b.String(), maxBytes)
}

func Line(s string) string { return Sanitize(s, MaxLine) }

func Error(err error) string {
	if err == nil {
		return ""
	}
	return Line(err.Error())
}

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

// %T keeps its type's name: Args alone would stringify the argument first, and every %T
// would print "string".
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

// Named string types, Stringers and structs must not carry a control character into a log.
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
