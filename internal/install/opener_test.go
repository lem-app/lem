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
func place(t *testing.T, m *installtest.Machine, v string) {
	t.Helper()
	if err := install.PlaceOpener(m.L, lib(m, v+"/lem")); err != nil {
		t.Fatal(err)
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
	if err := install.PlaceOpener(m.L, other); err != nil || link(t, m.L.Opener()) != "0.2.0/lem" {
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
	devbox := filepath.Join(m.L.ServicesDir(), "devbox")
	if err := os.MkdirAll(devbox, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, sock := range []string{m.L.OpenSock(), m.L.ConnectSock(), filepath.Join(devbox, "pg.sock")} {
		ln, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		ln.(*net.UnixListener).SetUnlinkOnClose(false)
		ln.Close()
	}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Lstat(m.L.Lib()); !os.IsNotExist(err) {
		t.Errorf("the library is left: %v\n%s", err, m.Lines())
	}
}

// Planted: the user's own file where the engine's sockets are, and a link there to a directory of theirs.
func TestMacUninstallTakesOnlyTheEnginesSockets(t *testing.T) {
	for _, linked := range []string{"services", "services/devbox"} {
		t.Run(linked, func(t *testing.T) {
			m, in := macMachine(t)
			if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.1.0"), CP: cp}); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			// Short: a socket's path is limited to about a hundred bytes.
			other, err := os.MkdirTemp("", "o")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(other) })
			theirs := filepath.Join(other, "devbox", "x.sock")
			if linked == "services/devbox" {
				theirs = filepath.Join(other, "x.sock")
			}
			mine := filepath.Join(m.L.ServicesDir(), "laptop", "notes")
			if linked == "services" {
				mine = filepath.Join(other, "laptop", "notes")
			}
			at := filepath.Join(m.L.RunDir(), filepath.FromSlash(linked))
			for _, dir := range []string{filepath.Dir(theirs), filepath.Dir(mine), filepath.Dir(at)} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			ln, err := net.Listen("unix", theirs)
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			plant(t, mine, "mine")
			symlink(t, other, at)
			if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			for _, p := range []string{theirs, mine} {
				if _, err := os.Lstat(p); err != nil {
					t.Errorf("taken: %v", err)
				}
			}
		})
	}
}

// Planted: the user's own file and link of each name. Neither is replaced, and neither is removed.
func TestPlaceOpenerNeverTouchesWhatIsNotLems(t *testing.T) {
	for name, c := range map[string]struct{ make func(*testing.T, string) }{
		"a program":                  {program},
		"a plain file":               {func(t *testing.T, p string) { plant(t, p, "mine") }},
		"a link":                     {func(t *testing.T, p string) { symlink(t, "/bin/true", p) }},
		"a broken link":              {func(t *testing.T, p string) { symlink(t, "/nowhere/xdg-open", p) }},
		"a link to another lem-open": {func(t *testing.T, p string) { symlink(t, "/nowhere/"+install.OpenerName, p) }},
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
			if err := install.PlaceOpener(m.L, lib(m, "0.1.0/lem")); err == nil {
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

// Planted: the user makes their own xdg-open in the moment the engine places Lem's. Whichever comes
// first stays, and theirs is never lost.
func TestPlaceOpenerRacesTheUser(t *testing.T) {
	m := installed(t, "0.1.0")
	place(t, m, "0.1.0")
	for i := range 200 {
		if err := os.Remove(xdgOpen(m)); err != nil {
			t.Fatal(err)
		}
		made := make(chan bool)
		go func() { made <- os.Symlink("/mine", xdgOpen(m)) == nil }()
		place(t, m, "0.1.0")
		want := m.L.Opener()
		if <-made {
			want = "/mine"
		}
		if got := link(t, xdgOpen(m)); got != want {
			t.Fatalf("round %d: %q, not %q", i, got, want)
		}
	}
}

// Planted: ~/.local/bin is a link to a folder of someone else's. Nothing is put there.
func TestPlaceOpenerFollowsNoLinkedFolder(t *testing.T) {
	m := installed(t, "0.1.0")
	other := t.TempDir()
	if err := os.RemoveAll(m.L.BinDir()); err != nil {
		t.Fatal(err)
	}
	symlink(t, other, m.L.BinDir())
	if err := install.PlaceOpener(m.L, lib(m, "0.1.0/lem")); err == nil {
		t.Error("nothing said of it")
	}
	if all, err := os.ReadDir(other); err != nil || len(all) != 0 {
		t.Fatalf("%v, %v", all, err)
	}
}

func TestNextXDGOpen(t *testing.T) {
	root := t.TempDir()
	at := func(d string) string { return filepath.Join(root, d, "xdg-open") }
	for _, d := range []string{"a", "b", "c"} {
		program(t, at(d))
	}
	plant(t, at("plain"), "not to be run")
	if err := os.MkdirAll(at("folder"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"to-a", "to-nothing"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	symlink(t, at("a"), at("to-a"))
	symlink(t, "/nowhere", at("to-nothing"))
	t.Chdir(root)
	for name, c := range map[string]struct {
		self string
		path []string
		want string
	}{
		"the next":                      {"a", []string{"a", "b", "c"}, "b"},
		"never one before it":           {"b", []string{"a", "b", "c"}, "c"},
		"not in the PATH":               {"a", []string{"b", "c"}, "b"},
		"by a link":                     {"a", []string{"to-a", "b"}, "b"},
		"itself again":                  {"a", []string{"a", "to-a", "a"}, ""},
		"one before it, again after it": {"b", []string{"a", "b", "a", "b"}, ""},
		"what does not run":             {"a", []string{"a", "plain", "folder", "to-nothing", "none", "c"}, "c"},
		"alone":                         {"a", []string{"a"}, ""},
		"none":                          {"a", nil, ""},
	} {
		dirs := []string{"b", "", "."} // of the folder the program is in, whoever's that is
		for _, d := range c.path {
			dirs = append(dirs, filepath.Join(root, d))
		}
		want := c.want
		if want != "" {
			want = at(want)
		}
		if got := install.NextXDGOpen(at(c.self), dirs); got != want {
			t.Errorf("%s: %q, not %q", name, got, want)
		}
	}
}
