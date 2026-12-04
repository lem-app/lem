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

package install

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// §6.1, §11.1: nothing below main reads the environment, resolves HOME or
// executes a command. The installer packages' non-test sources must not
// import os/exec or os/user, nor use the environment through os, syscall
// or golang.org/x/sys/unix under any import name (Getenv, LookupEnv,
// Environ, Setenv, Unsetenv, Clearenv, ExpandEnv, UserHomeDir). A planted
// os.Getenv, or unix.Getenv, makes this fail.
func TestNoEnvironmentOrExecBelowMain(t *testing.T) {
	banned := map[string]bool{"Getenv": true, "LookupEnv": true, "Environ": true, "UserHomeDir": true, "Setenv": true,
		"Unsetenv": true, "Clearenv": true, "ExpandEnv": true}
	envPkgs := map[string]bool{"os": true, "syscall": true, "golang.org/x/sys/unix": true}
	for _, dir := range []string{".", "../release"} {
		files, err := filepath.Glob(filepath.Join(dir, "*.go"))
		if err != nil {
			t.Fatal(err)
		}
		checked := 0
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			checked++
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, f, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			names := map[string]string{} // local import name -> path
			for _, imp := range file.Imports {
				p, _ := strconv.Unquote(imp.Path.Value)
				if p == "os/exec" || p == "os/user" {
					t.Errorf("%s imports %s", f, p)
				}
				name := p[strings.LastIndexByte(p, '/')+1:]
				if imp.Name != nil {
					name = imp.Name.Name
				}
				if name == "." && envPkgs[p] {
					t.Errorf("%s dot-imports %s", f, p)
				}
				names[name] = p
			}
			ast.Inspect(file, func(n ast.Node) bool {
				sel, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok && envPkgs[names[id.Name]] && banned[sel.Sel.Name] {
					t.Errorf("%s: %s.%s at %s", f, names[id.Name], sel.Sel.Name, fset.Position(sel.Pos()))
				}
				return true
			})
		}
		if checked == 0 {
			t.Fatalf("no sources in %s", dir)
		}
	}
}

func TestLayoutFrom(t *testing.T) {
	l := LayoutFrom(map[string]string{"HOME": "/home/u", "XDG_CONFIG_HOME": "relative/ignored", "XDG_STATE_HOME": "/home/u/st", "XDG_RUNTIME_DIR": "/run/user/1"})
	if l.ConfigHome != "/home/u/.config" || l.StateDir() != "/home/u/st/lem" || l.Lib() != "/home/u/.local/lib/lem" ||
		l.UnitDir() != "/home/u/.config/systemd/user" || l.RuntimeDir != "/run/user/1" || l.CurrentBin() != "/home/u/.local/lib/lem/current/lem" {
		t.Fatalf("%+v", l)
	}
	if err := LayoutFrom(map[string]string{"HOME": "/home/u", "XDG_CONFIG_HOME": "/etc/xdg"}).check(); !errors.Is(err, ErrLayout) {
		t.Fatalf("config outside HOME: %v", err)
	}
	if err := LayoutFrom(map[string]string{"HOME": "/"}).check(); !errors.Is(err, ErrLayout) {
		t.Fatalf("HOME=/: %v", err)
	}
	got := l.createdDirs()
	want := []string{"/home/u/.local", "/home/u/.local/lib", "/home/u/.local/lib/lem", "/home/u/.local/bin", "/home/u/.config", "/home/u/.config/systemd", "/home/u/.config/systemd/user", "/home/u/.config/lem"}
	if !slices.Equal(got, want) {
		t.Fatalf("createdDirs %v", got)
	}
}

// R-13: the frozen placeholder contexts. Every rule refuses a template
// that breaks it, before anything is switched.
func TestRender(t *testing.T) {
	v := renderValues{LemBin: "/home/u/.local/lib/lem/current/lem", TmuxBin: "/opt/my tmux/100%/$x/tmux"}
	out, err := render(unitEngine, []byte("[Service]\nExecStart=@LEM_BIN@ engine run\nEnvironment=LEM_TMUX_BIN=@TMUX_BIN@\n"), v)
	if err != nil {
		t.Fatal(err)
	}
	want := "[Service]\nExecStart=\"/home/u/.local/lib/lem/current/lem\" engine run\nEnvironment=\"LEM_TMUX_BIN=/opt/my tmux/100%%/$x/tmux\"\n"
	if string(out) != want {
		t.Fatalf("got\n%s\nwant\n%s", out, want)
	}
	out, err = render(unitTmux, []byte("ExecStart=@TMUX_BIN@ -D -S %t/lem-tmux/tmux.sock\n"), v)
	if err != nil || string(out) != "ExecStart=\"/opt/my tmux/100%%/$$x/tmux\" -D -S %t/lem-tmux/tmux.sock\n" {
		t.Fatalf("%q %v", out, err)
	}
	for name, c := range map[string]struct{ file, tmpl string }{
		"tmux.conf":            {tmuxConf, "run-shell @TMUX_BIN@\n"},
		"WorkingDirectory":     {unitEngine, "WorkingDirectory=@LEM_BIN@\n"},
		"a comment":            {unitEngine, "# runs @LEM_BIN@\n"},
		"part of a word":       {unitEngine, "ExecStart=@LEM_BIN@x engine run\n"},
		"prefixed word":        {unitEngine, "ExecStart=-@LEM_BIN@ engine run\n"},
		"unknown token":        {unitEngine, "ExecStart=@LEM_BIN@ --x=@HOME_DIR@\n"},
		"unknown alone":        {unitEngine, "ExecStart=@FOO@\n"},
		"quoted ExecStart":     {unitEngine, "ExecStart=@LEM_BIN@ \"engine run\"\n"},
		"Environment prefixed": {unitEngine, "Environment=X=a@TMUX_BIN@\n"},
		"Environment two":      {unitEngine, "Environment=X=@TMUX_BIN@ Y=1\n"},
		"Environment name":     {unitEngine, "Environment=1X=@TMUX_BIN@\n"},
		"indented":             {unitEngine, " ExecStart=@LEM_BIN@\n"},
		"CR":                   {unitEngine, "ExecStart=@LEM_BIN@ engine run\r\n"},
	} {
		if _, err := render(c.file, []byte(c.tmpl), v); !errors.Is(err, ErrTemplate) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, bad := range []string{"relative/lem", "/a\"b/lem", "/a\\b/lem", "/a\nb/lem", "/x/@LEM_BIN@/lem"} {
		if _, err := render(unitEngine, []byte("ExecStart=@LEM_BIN@\n"), renderValues{LemBin: bad, TmuxBin: "/usr/bin/tmux"}); !errors.Is(err, ErrTemplate) {
			t.Errorf("path %q: %v", bad, err)
		}
	}
	// A template without placeholders is passed through unchanged.
	if out, err := render(tmuxConf, []byte("set -g @plugin 'x'\n"), v); err != nil || string(out) != "set -g @plugin 'x'\n" {
		t.Fatalf("tmux.conf: %q %v", out, err)
	}
}

type fakeRunner struct {
	out, errOut string
	code        int
	argv        [][]string
}

func (f *fakeRunner) Run(_ context.Context, argv []string) ([]byte, []byte, int, error) {
	f.argv = append(f.argv, argv)
	return []byte(f.out), []byte(f.errOut), f.code, nil
}

// The systemctl adapter: the commands it runs and how it reads them.
func TestSystemctlAdapter(t *testing.T) {
	ctx := context.Background()
	r := &fakeRunner{out: "degraded\n", code: 1}
	s := &cliSystemd{r: r, uid: 1000}
	if st, err := s.IsSystemRunning(ctx); err != nil || st != "degraded" {
		t.Fatalf("is-system-running: %q %v (the exit status must not matter)", st, err)
	}
	r.out, r.code = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=4242\nNRestarts=3\nExecMainCode=0\nExecMainStatus=0\n", 0
	u, err := s.Show(ctx, unitEngine)
	if err != nil {
		t.Fatal(err)
	}
	if u.MainPID != 4242 || u.NRestarts != 3 || u.ActiveState != "active" || u.UnitFileState != "enabled" {
		t.Fatalf("%+v", u)
	}
	r.out = "HOME=/home/u\nXDG_RUNTIME_DIR=/run/user/1000\nPATH=$'/a b:/usr/bin'\nX\n"
	env, err := s.Environment(ctx)
	if err != nil || env["HOME"] != "/home/u" || env["PATH"] != "/a b:/usr/bin" || len(env) != 3 {
		t.Fatalf("%v %v", env, err)
	}
	r.out = "yes\n"
	if on, err := s.Linger(ctx); err != nil || !on {
		t.Fatalf("linger %v %v", on, err)
	}
	r.argv = nil
	_ = s.Verify(ctx, "/s/runtime", []string{"/s/lem-tmux.service", "/s/lem-engine.service"})
	_ = s.RunTransient(ctx, "lem-uninstall-1", []string{"/l/lem", "uninstall", "--yes"})
	_ = s.SetLinger(ctx, true)
	_ = s.EnableNow(ctx, unitEngine)
	want := [][]string{
		{"env", "XDG_RUNTIME_DIR=/s/runtime", "systemd-analyze", "--user", "verify", "/s/lem-tmux.service", "/s/lem-engine.service"},
		{"systemd-run", "--user", "--collect", "--quiet", "--unit=lem-uninstall-1", "--", "/l/lem", "uninstall", "--yes"},
		{"loginctl", "enable-linger"},
		{"systemctl", "--user", "enable", "--now", unitEngine},
	}
	for i := range want {
		if !slices.Equal(r.argv[i], want[i]) {
			t.Errorf("command %d: %v, want %v", i, r.argv[i], want[i])
		}
	}
	r.code, r.errOut = 1, "Failed: \x1b[31mbad\x1b[0m"
	if err := s.DaemonReload(ctx); err == nil || strings.Contains(err.Error(), "\x1b") {
		t.Fatalf("a failure, sanitised: %v", err)
	}
}

func TestMountinfo(t *testing.T) {
	mi := []byte("22 1 259:2 / / rw shared:1 - ext4 /dev/x rw\n" +
		"40 22 0:50 / /home rw shared:2 - nfs4 srv:/home rw\n" +
		"41 40 0:51 / /home/u/my\\040files rw - fuse.sshfs h: rw\n" +
		"42 22 0:52 / /homework rw - ext4 /dev/y rw\n")
	m := parseMountinfo(mi)
	for p, want := range map[string]string{"/home/u": "nfs4", "/home/u/my files/x": "fuse.sshfs", "/homework/a": "ext4", "/var": "ext4"} {
		if got := fsTypeOf(m, p); got != want {
			t.Errorf("%s: %s, want %s", p, got, want)
		}
	}
	for fs, network := range map[string]bool{"nfs4": true, "nfs": true, "cifs": true, "fuse.sshfs": true, "fuse.rclone": true, "ceph": true, "ext4": false, "btrfs": false, "fuse.portal": false, "tmpfs": false} {
		if networkFS.MatchString(fs) != network {
			t.Errorf("%s: network %v", fs, !network)
		}
	}
}

func TestInsideLem(t *testing.T) {
	for cg, want := range map[string]bool{
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-tmux.service\n":     true,
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-engine.service\n":   true,
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-agent.service\n":    true, // before v0.1.4 (legacy.go)
		"12:pids:/user.slice/user-1000.slice/user@1000.service/lem-tmux.service\n":          true,
		"0::/user.slice/user-1000.slice/session-2.scope\n":                                  false,
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/not-lem-tmux.service\n": false,
	} {
		in := &Installer{Host: cgroupHost(cg)}
		if in.insideLem(context.Background()) != want {
			t.Errorf("%q: %v", cg, !want)
		}
	}
}

type cgroupHost string

func (c cgroupHost) Mountinfo() ([]byte, error)  { return nil, nil }
func (c cgroupHost) SelfCgroup() ([]byte, error) { return []byte(c), nil }
func (c cgroupHost) Exe(int) (string, error)     { return "", os.ErrNotExist }
func (c cgroupHost) OSRelease() ([]byte, error)  { return nil, nil }

func TestRecordSchema(t *testing.T) {
	if _, err := parseRecord([]byte(`{"schema":2,"something_new":1}`)); !errors.Is(err, ErrNewerRecord) {
		t.Fatalf("newer: %v", err)
	}
	for _, b := range []string{`not json`, `{}`, `{"schema":1,"unknown":1}`, `{"schema":0}`} {
		if _, err := parseRecord([]byte(b)); !errors.Is(err, ErrCorruptRecord) {
			t.Errorf("%s: %v", b, err)
		}
	}
	r := newRecord()
	r.recordHash("/a", "h1")
	r.recordHash("/a", "h2")
	b, _ := r.marshal()
	back, err := parseRecord(b)
	if err != nil || !back.hasHash("/a", "h1") || !back.hasHash("/a", "h2") {
		t.Fatalf("%v", err)
	}
}

func TestDiff(t *testing.T) {
	d := diff([]byte("a\nb\nc\n"), []byte("a\nB\nc\n"))
	if !strings.Contains(d, "- b") || !strings.Contains(d, "+ B") || strings.Contains(d, "a") {
		t.Fatalf("%q", d)
	}
}
