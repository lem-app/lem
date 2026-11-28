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

package display

import (
	"errors"
	"io/fs"
	"strings"
	"testing"
	"time"
)

func TestSanitize(t *testing.T) {
	cases := map[string]string{
		"Alice":                           "Alice",
		"\x1b[31mRed\x1b[0m":              "Red",
		"\x1b[2J\x1b[HClear":              "Clear",
		"\x1b]0;title\x07Name":            "Name",
		"\x1b]8;;https://x\x1b\\Link":     "Link",
		"\u009b31mC1":                     "C1",
		"Ev\u202eil\u2066":                "Evil",
		"a\u200bb\u00adc":                 "abc",
		"tab\there\nnew\rline\x00\x7f":    "tabherenewline",
		"\x1bc reset":                     " reset",
		"Zoë 李":                           "Zoë 李",
		"\x1bPq#0;2;0;0;0\x1b\\after DCS": "after DCS",
	}
	for in, want := range cases {
		if got := Sanitize(in, 128); got != want {
			t.Errorf("Sanitize(%q) = %q, want %q", in, got, want)
		}
	}
	if got := Line(strings.Repeat("x", 5000)); len(got) != MaxLine {
		t.Fatalf("Line kept %d bytes", len(got))
	}
}

func TestCleanKeepsTheChain(t *testing.T) {
	err := Clean(&fs.PathError{Op: "open", Path: "\x1b]0;x\x07p", Err: fs.ErrNotExist})
	if strings.ContainsAny(err.Error(), "\x1b\x07") || !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%q", err.Error())
	}
	if Clean(nil) != nil || Error(nil) != "" {
		t.Fatal("nil")
	}
}

func TestArgs(t *testing.T) {
	got := Args([]any{"a\x1b[2Jb", errors.New("c\x1b]0;d\x07e"), 7, time.Second})
	if got[0] != "ab" || got[1] != "ce" || got[2] != 7 || got[3] != time.Second {
		t.Fatalf("%#v", got)
	}
}

type reason string

type stringer struct{}

func (stringer) String() string { return "s\x1b[31mt‮" }

type code int

func (code) String() string { return "c\x1b]0;x\x07d" }

// Every non-numeric argument is sanitised: named string types, Stringers,
// numeric Stringers outside package time, byte slices and structs.
func TestArgsSanitisesEveryNonNumericArgument(t *testing.T) {
	got := Args([]any{reason("r\x1b[2Jx"), stringer{}, code(1), []byte("b\x07y"), struct{ S string }{"\x1b[1m"}, true, uint8(3), 1.5, nil})
	want := []any{"rx", "st", "cd", "[98 7 121]", "{}", true, uint8(3), 1.5, nil}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("arg %d: %#v, want %#v", i, got[i], want[i])
		}
	}
}

// %T keeps the argument's type (review integration-go-1, N3); everything
// else is sanitised as Args does, widths and %% included.
func TestSprintfKeepsTypes(t *testing.T) {
	got := Sprintf("send %T: %v %5d%% %s", &cleaned{}, errors.New("e\x1b[2Jf"), 7, reason("r\x07s"))
	if want := "send *display.cleaned: ef     7% rs"; got != want {
		t.Fatalf("%q, want %q", got, want)
	}
	if got := Sprintf("%*d|%T", 3, 1, 2); got != "  1|int" {
		t.Fatalf("%q", got)
	}
}
