// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"os"
	"slices"
	"testing"
)

// fakeProcs stands in for the runtime on a machine of so many CPUs, and returns what was set.
func fakeProcs(t *testing.T, cpus int) (set func() []int) {
	t.Helper()
	var calls []int
	was := procs
	procs = func(n int) int {
		if n > 0 {
			calls = append(calls, n)
		}
		return cpus
	}
	t.Cleanup(func() { procs = was })
	return func() []int { got := calls; calls = nil; return got }
}

// noProcsInEnv is an environment without GOMAXPROCS, as a service manager starts the commands.
func noProcsInEnv(t *testing.T) {
	t.Helper()
	if was, ok := os.LookupEnv("GOMAXPROCS"); ok {
		if err := os.Unsetenv("GOMAXPROCS"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Setenv("GOMAXPROCS", was) })
	}
}

// The bound lowers what the runtime chose on a machine with many CPUs and nothing else: not
// what it chose on a small one or under a CPU limit, and never what the environment says.
func TestProcsBound(t *testing.T) {
	noProcsInEnv(t)
	for _, c := range []struct {
		name string
		cpus int
		env  *string
		want []int
	}{
		{"many CPUs", 128, nil, []int{procsMax}},
		{"one more than the bound", procsMax + 1, nil, []int{procsMax}},
		{"as many as the bound", procsMax, nil, nil},
		{"a small machine, or a CPU limit", 2, nil, nil},
		{"GOMAXPROCS above the bound", 128, ptr("64"), nil},
		{"GOMAXPROCS below it", 128, ptr("2"), nil},
		{"GOMAXPROCS set to nothing", 128, ptr(""), []int{procsMax}},
	} {
		t.Run(c.name, func(t *testing.T) {
			set := fakeProcs(t, c.cpus)
			if c.env != nil {
				t.Setenv("GOMAXPROCS", *c.env)
			}
			boundProcs()
			if got := set(); !slices.Equal(got, c.want) {
				t.Errorf("GOMAXPROCS was set to %v, want %v", got, c.want)
			}
		})
	}
}

func ptr(s string) *string { return &s }

// The two commands that stay running are bounded, under either name of the engine's; a
// command that does its work and exits is left as the runtime started it.
func TestProcsBoundIsForTheCommandsThatStayRunning(t *testing.T) {
	stateHome(t)
	noProcsInEnv(t)
	set := fakeProcs(t, 128)
	for _, c := range []struct {
		args    []string
		bounded bool
	}{
		{[]string{"engine", "run"}, true},
		{[]string{legacyCommand, "run"}, true},
		{[]string{holderCommand, "a", "b"}, true},
		{[]string{"status"}, false},
		{[]string{"version"}, false},
		{[]string{"help"}, false},
	} {
		lem(t, c.args...)
		if got := set(); (len(got) == 1 && got[0] == procsMax) != c.bounded || len(got) > 1 {
			t.Errorf("lem %v set GOMAXPROCS to %v; bounded: %v", c.args, got, c.bounded)
		}
	}
	t.Setenv("GOMAXPROCS", "64")
	for _, args := range [][]string{{"engine", "run"}, {holderCommand, "a", "b"}} {
		lem(t, args...)
		if got := set(); len(got) != 0 {
			t.Errorf("with GOMAXPROCS in the environment, lem %v set it to %v", args, got)
		}
	}
}
