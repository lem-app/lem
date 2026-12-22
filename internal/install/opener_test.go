// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

func xdgOpen(m *installtest.Machine) string { return filepath.Join(m.L.BinDir(), "xdg-open") }

// place is what the engine of version v does as it starts, by way of "current".
func place(t *testing.T, m *installtest.Machine, v string, path ...string) {
	t.Helper()
	if err := install.PlaceOpener(m.L, lib(m, v+"/lem"), filepath.Join(path...)); err != nil {
		t.Fatal(err)
	}
}

func skipWithXDGOpen(t *testing.T) {
	t.Helper()
	if p := install.FindXDGOpen("", []string{"/usr/local/bin", "/usr/bin", "/bin"}); p != "" {
		t.Skip("this machine has " + p)
	}
}

func program(t *testing.T, path string) {
	t.Helper()
	plant(t, path, "#!/bin/sh\n")
	if err := os.Chmod(path, 0o700); err != nil {
		t.Fatal(err)
	}
}

func TestPlaceOpenerNamesTheEngineThatRuns(t *testing.T) {
	skipWithXDGOpen(t)
	m := installed(t, "0.1.0")
	place(t, m, "current")
	if got := link(t, m.L.Opener()); got != "0.1.0/lem" {
		t.Fatalf("lem-open names %q", got)
	}
	if got := link(t, xdgOpen(m)); got != m.L.Opener() {
		t.Fatalf("xdg-open names %q", got)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	place(t, m, "current")
	place(t, m, "current")
	if got := link(t, m.L.Opener()); got != "0.2.0/lem" {
		t.Fatalf("after an update lem-open names %q", got)
	}
	// Built in a checkout, or a copy of it elsewhere.
	other := filepath.Join(t.TempDir(), "0.2.0", "lem")
	program(t, other)
	if err := install.PlaceOpener(m.L, other, ""); err != nil || link(t, m.L.Opener()) != "0.2.0/lem" {
		t.Fatalf("an engine that is not installed: %v, %q", err, link(t, m.L.Opener()))
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{m.L.Lib(), m.L.BinDir()} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("left after uninstalling: %s, %v", p, err)
		}
	}
}

// On a Mac there is no xdg-open to stand in for, and "open", which opens files and apps too, stays
// the machine's: lem-open alone is placed. What the engine left goes with the library.
func TestMacPlaceOpener(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.1.0"), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	place(t, m, "current")
	if got := link(t, m.L.Opener()); got != "0.1.0/lem" {
		t.Fatalf("lem-open names %q", got)
	}
	names, err := os.ReadDir(m.L.BinDir())
	if err != nil || len(names) != 1 || names[0].Name() != "lem" {
		t.Fatalf("in %s: %v, %v", m.L.BinDir(), names, err)
	}
	if err := os.MkdirAll(m.L.RunDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", m.L.OpenSock())
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Lstat(m.L.Lib()); !os.IsNotExist(err) {
		t.Errorf("the library is left: %v\n%s", err, m.Lines())
	}
}

// Planted: the user's own file and link of each name. Neither is replaced, and neither is removed.
func TestPlaceOpenerNeverTouchesWhatIsNotLems(t *testing.T) {
	skipWithXDGOpen(t)
	for name, c := range map[string]struct{ make func(*testing.T, string) }{
		"a program":     {program},
		"a plain file":  {func(t *testing.T, p string) { plant(t, p, "mine") }},
		"a link":        {func(t *testing.T, p string) { symlink(t, "/bin/true", p) }},
		"a broken link": {func(t *testing.T, p string) { symlink(t, "/nowhere/xdg-open", p) }},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			c.make(t, xdgOpen(m))
			before, _ := os.Lstat(xdgOpen(m))
			place(t, m, "0.1.0")
			if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
				t.Fatal(err)
			}
			if after, err := os.Lstat(xdgOpen(m)); err != nil || !os.SameFile(before, after) {
				t.Fatalf("%v", err)
			}
			m = installed(t, "0.1.0")
			c.make(t, m.L.Opener())
			before, _ = os.Lstat(m.L.Opener())
			if err := install.PlaceOpener(m.L, lib(m, "0.1.0/lem"), ""); err == nil {
				t.Error("nothing said of a lem-open Lem did not make")
			}
			if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
				t.Fatal(err)
			}
			if after, err := os.Lstat(m.L.Opener()); err != nil || !os.SameFile(before, after) {
				t.Fatalf("lem-open: %v", err)
			}
		})
	}
}

func symlink(t *testing.T, target, p string) {
	t.Helper()
	if err := os.Symlink(target, p); err != nil {
		t.Fatal(err)
	}
}

// A machine that has an xdg-open keeps it, and one that comes to have it loses Lem's.
func TestPlaceOpenerGivesWayToTheSystem(t *testing.T) {
	skipWithXDGOpen(t)
	m := installed(t, "0.1.0")
	dir := t.TempDir()
	real := filepath.Join(dir, "xdg-open")
	program(t, real)
	place(t, m, "0.1.0", dir)
	if got := link(t, xdgOpen(m)); got != "" {
		t.Fatalf("placed beside the machine's: %s", got)
	}
	if err := os.Remove(real); err != nil {
		t.Fatal(err)
	}
	place(t, m, "0.1.0", dir)
	if got := link(t, xdgOpen(m)); got != m.L.Opener() {
		t.Fatalf("not placed: %q", got)
	}
	// Where the engine's PATH does not lead and the user's may.
	program(t, filepath.Join(m.Home, "bin", "xdg-open"))
	place(t, m, "0.1.0", dir)
	if got := link(t, xdgOpen(m)); got != "" {
		t.Fatalf("kept in front of the machine's: %s", got)
	}
}
