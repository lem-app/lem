// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package selfupdate

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func TestCheck(t *testing.T) {
	for _, c := range []struct {
		running, want string
		already, ok   bool
	}{
		{"0.2.1", "0.2.2", false, true},
		{"v0.2.1", "0.3.0", false, true},
		{"0.2.2", "0.2.2", true, true},
		{"0.2.2-rc.1", "0.2.2", false, true},
		{"0.2.2-rc.1", "0.2.2-rc.2", false, true},
		{"0.2.2-rc.2", "0.2.2-rc.2", true, true},
		// No downgrade.
		{"0.2.2", "0.2.1", false, false},
		{"0.2.2-rc.2", "0.2.2-rc.1", false, false},
		{"0.2.2", "0.2.2-rc.9", false, false},
		// A candidate only over a candidate of its own version.
		{"0.2.1", "0.2.2-rc.1", false, false},
		{"0.2.1-rc.3", "0.2.2-rc.1", false, false},
		// A development build, and versions that are not.
		{"", "0.2.2", false, false},
		{"dev", "0.2.2", false, false},
		{"0.2.1", "v0.2.2", false, false},
		{"0.2.1", "latest", false, false},
		{"0.2.1", "", false, false},
		{"0.2.1", "0.2.2-rc.0", false, false},
	} {
		already, err := Check(c.running, c.want)
		if already != c.already || (err == nil) != c.ok {
			t.Errorf("Check(%q, %q) = %v, %v; want %v, ok %v", c.running, c.want, already, err, c.already, c.ok)
		}
		var re *resource.Error
		if err != nil && (!errors.As(err, &re) || re.Message == "") {
			t.Errorf("Check(%q, %q): %v is no error for the owner", c.running, c.want, err)
		}
	}
}

func TestSystemdRunArgv(t *testing.T) {
	got := systemdRunArgv(map[string]string{"XDG_STATE_HOME": "/s", "OTHER": "x"}, []string{"/l/lem", "update", "--version", "v0.2.2"})
	want := []string{"systemd-run", "--user", "--collect", "--quiet", "--unit=lem-update", "--description=Lem update",
		"--setenv=XDG_STATE_HOME=/s", "--", "/l/lem", "update", "--version", "v0.2.2"}
	if !slices.Equal(got, want) {
		t.Fatalf("argv\n got %q\nwant %q", got, want)
	}
}

func TestStartRefuses(t *testing.T) {
	ran := false
	run := func(context.Context, []string) ([]byte, int, error) { ran = true; return nil, 0, nil }
	for _, s := range []*Starter{
		{Self: "lem", Run: run},
		{Self: "/home/$USER/lem", Run: run},
		{Self: "/home/a%h/lem", Run: run},
		{Self: "/l/lem", Env: map[string]string{"XDG_STATE_HOME": "/s/$HOME"}, Run: run},
	} {
		if err := s.Start(context.Background(), "0.2.2"); err == nil {
			t.Errorf("%+v started", s)
		}
	}
	if err := (&Starter{Self: "/l/lem", Run: run}).Start(context.Background(), "0.2.2 --allow-downgrade"); err == nil {
		t.Error("a version with a flag in it started")
	}
	if ran {
		t.Error("a refused start ran the service manager")
	}
}
