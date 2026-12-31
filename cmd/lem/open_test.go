// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/opener"
)

// Under the opener's names this test program is lem, as main has it.
func TestMain(m *testing.M) {
	if code, ok := runAs(os.Args[0], os.Args[1:]); ok {
		os.Exit(code)
	}
	os.Exit(m.Run())
}

// opensHere is an engine's end that shows every address, or none, and says them.
func opensHere(t *testing.T, shows bool) (asked func() []string) {
	t.Helper()
	run, err := os.MkdirTemp("", "run")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(run) })
	t.Setenv("HOME", filepath.Join(run, "home"))
	t.Setenv("XDG_RUNTIME_DIR", run)
	t.Setenv("PATH", filepath.Join(run, "bin"))
	got := make(chan string, 16)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	sock := layoutFrom(environment()).OpenSock()
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		t.Fatal(err)
	}
	go func() {
		defer close(done)
		if err := opener.Serve(ctx, opener.Config{Socket: sock, Logf: t.Logf,
			Terminal: func(context.Context, int) (string, error) { return "trm", nil },
			Ask:      func(_ context.Context, _, address string, _ opener.Back) bool { got <- address; return shows }}); err != nil {
			t.Error(err)
		}
	}()
	t.Cleanup(func() { cancel(); <-done })
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if fi, err := os.Stat(sock); err == nil && fi.Mode().Perm() == 0o600 {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the socket never came")
		}
	}
	return func() (all []string) {
		for len(got) > 0 {
			all = append(all, <-got)
		}
		return all
	}
}

func TestLemUnderTheOpenersNames(t *testing.T) {
	asked := opensHere(t, true)
	const page = "https://a.example/"
	if _, ok := runAs("/home/u/.local/bin/lem", []string{"open", page}); ok {
		t.Fatal("lem is not itself")
	}
	for name, c := range map[string]struct {
		arg0 string
		args []string
		code int
	}{
		"lem-open":                      {"/x/lem-open", []string{page}, 0},
		"xdg-open":                      {"xdg-open", []string{page}, 0},
		"xdg-open, a file":              {"xdg-open", []string{"/etc/passwd"}, 127},
		"xdg-open, a file's address":    {"xdg-open", []string{"file:///etc/passwd"}, 127},
		"xdg-open, an option":           {"xdg-open", []string{"--version"}, 127},
		"xdg-open, nothing":             {"xdg-open", nil, 127},
		"lem-open, two":                 {"lem-open", []string{page, page}, 127},
		"lem-open, a command of lem's":  {"lem-open", []string{"uninstall"}, 127},
		"lem-open, a way to go wrong":   {"lem-open", []string{"javascript:alert(1)"}, 127},
		"xdg-open, a page and a string": {"xdg-open", []string{page, "x"}, 127},
	} {
		code, ok := runAs(c.arg0, c.args)
		if !ok || code != c.code || (len(asked()) == 1) != (c.code == 0) {
			t.Errorf("%s: %d, %v", name, code, ok)
		}
	}
	if code := runWith(nil, []string{"open", page}, nil, io.Discard, io.Discard); code != 0 || !slices.Equal(asked(), []string{page}) {
		t.Errorf("lem open: %d", code)
	}
	if code := runWith(nil, []string{"open"}, nil, io.Discard, io.Discard); code != 2 {
		t.Errorf("lem open without an address: %d", code)
	}
}

// The machine has an xdg-open of its own, further on in the PATH. It gets all that the owner is not
// asked about, as it was given, whether the engine says no or none runs.
func TestStandInGivesWay(t *testing.T) {
	const page = "https://a.example/"
	for name, c := range map[string]struct {
		args  []string
		no    bool // the engine says no, as outside its terminals
		none  bool // no engine
		asked bool
		gives bool
	}{
		"a page":                       {args: []string{page}, asked: true},
		"a page nobody is asked about": {args: []string{page}, no: true, asked: true, gives: true},
		"no engine":                    {args: []string{page}, none: true, gives: true},
		"a file":                       {args: []string{"/etc/passwd"}, gives: true},
		"a file's address":             {args: []string{"file:///etc/passwd"}, gives: true},
		"another scheme":               {args: []string{"mailto:a@a.example"}, gives: true},
		"an option":                    {args: []string{"--version"}, gives: true},
		"nothing":                      {gives: true},
		"more than an address":         {args: []string{page, "x y"}, gives: true},
	} {
		t.Run(name, func(t *testing.T) {
			asked := opensHere(t, !c.no)
			if c.none {
				t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
				t.Setenv("HOME", t.TempDir()) // where a Mac has the socket
			}
			self, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			ours, theirs := t.TempDir(), t.TempDir()
			if err := os.Symlink(self, filepath.Join(ours, "xdg-open")); err != nil {
				t.Fatal(err)
			}
			ran := filepath.Join(theirs, "ran")
			if err := os.WriteFile(filepath.Join(theirs, "xdg-open"),
				[]byte("#!/bin/sh\n: >'"+ran+"'\nfor a; do printf '%s\\n' \"$a\" >>'"+ran+"'; done\nexit 3\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", ours+string(filepath.ListSeparator)+theirs)
			cmd := exec.Command(filepath.Join(ours, "xdg-open"), c.args...)
			_ = cmd.Run()
			code := cmd.ProcessState.ExitCode()
			b, err := os.ReadFile(ran)
			if gave := err == nil; gave != c.gives || gave && code != 3 || !gave && code != 0 {
				t.Errorf("ended with %d; the machine's own ran: %v", code, gave)
			}
			if want := strings.Join(append(c.args, ""), "\n"); c.gives && string(b) != want {
				t.Errorf("the machine's own was given %q, not %q", b, want)
			}
			if got := asked(); (len(got) == 1) != c.asked {
				t.Errorf("asked %q", got)
			}
		})
	}
}

// What a holder's shells inherit is its own environment, once the command has set it up.
func TestHolderCommandGivesItsShellsABrowser(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("the holder's log takes the process's output on macOS")
	}
	root := t.TempDir()
	for name, c := range map[string]struct {
		home   string
		absent bool
		user   *string
		want   string // "" for unset
	}{
		"Lem's opener":              {home: "/u", want: "/u/.local/lib/lem/lem-open"},
		"the user's own":            {home: "/u", user: ptr("firefox"), want: "firefox"},
		"the user's, set to none":   {home: "/u", user: ptr(""), want: "set to nothing"},
		"a home with a space in it": {home: "/a b"},
		"a home with a colon in it": {home: "/a:b"},
		"no opener placed":          {home: "/none", absent: true},
	} {
		t.Run(name, func(t *testing.T) {
			stateHome(t)
			home := filepath.Join(root, c.home)
			t.Setenv("HOME", home)
			path := filepath.Join(home, ".local/lib/lem/lem-open")
			if !c.absent {
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, nil, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("BROWSER", "")
			if c.user == nil {
				_ = os.Unsetenv("BROWSER")
			} else {
				t.Setenv("BROWSER", *c.user)
			}
			dir := filepath.Join(t.TempDir(), "run")
			if err := os.Mkdir(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			// It ends at once, on a directory it refuses, and has by then set up its environment.
			if code, _, _ := lem(t, holderCommand, filepath.Join(dir, "holder.sock")); code != 1 {
				t.Fatalf("exit %d", code)
			}
			want := c.want
			if strings.HasPrefix(want, "/") {
				want = path
			}
			got, set := os.LookupEnv("BROWSER")
			if set && got == "" {
				got = "set to nothing"
			}
			if got != want {
				t.Errorf("BROWSER is %q, not %q", got, want)
			}
		})
	}
}

// Planted: two copies of lem, each the xdg-open of a folder that is in the PATH twice, and each not
// the other's file. Each asks, and neither runs the other for ever.
func TestTwoStandInsEnd(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	dirs := []string{t.TempDir(), t.TempDir()}
	for _, d := range dirs {
		if err := os.WriteFile(filepath.Join(d, "xdg-open"), b, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	asked := opensHere(t, false)
	t.Setenv("PATH", strings.Join(append(dirs, dirs...), string(filepath.ListSeparator)))
	for _, d := range dirs {
		for page, asks := range map[string]int{"https://a.example/": 2, "file:///etc/passwd": 0} {
			if d == dirs[1] {
				asks /= 2 // the one before it is not gone back to
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			cmd := exec.CommandContext(ctx, filepath.Join(d, "xdg-open"), page)
			_ = cmd.Run()
			cancel()
			if got, n := cmd.ProcessState.ExitCode(), len(asked()); got != exitNoOpener || n != asks {
				t.Fatalf("%s: ended with %d, asked %d times, not %d", page, got, n, asks)
			}
		}
	}
}
