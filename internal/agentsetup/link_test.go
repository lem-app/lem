// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/iotest"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/agentplugin"
)

// linkBox is a home with Lem's folder and OpenCode in it, as npm installs that.
type linkBox struct {
	*box
	l *Link
}

func newLinkBox(t *testing.T, version string) *linkBox {
	t.Helper()
	b := newBox(t)
	b.home = filepath.Join(b.home, "u")
	b.Lib = filepath.Join(b.home, ".local/lib/lem")
	if err := os.MkdirAll(b.Lib, 0o700); err != nil {
		t.Fatal(err)
	}
	lb := &linkBox{box: b, l: Of(b.Lib, b.home, nil).Links[0]}
	// Not what this machine itself has.
	lb.l.Programs = nil
	if version != "" {
		lb.l.Programs = []string{b.opencode(filepath.Join(b.home, "npm"), version)}
	}
	return lb
}

// opencode puts the program below dir as npm does, a link to it in bin, and gives its path.
func (b *box) opencode(dir, version string) string {
	b.t.Helper()
	pkg := filepath.Join(dir, "lib/node_modules/@opencode/cli")
	for _, d := range []string{filepath.Join(pkg, "bin"), filepath.Join(dir, "bin")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			b.t.Fatal(err)
		}
	}
	if version != "unknown" {
		b.write(filepath.Join(pkg, "package.json"), fmt.Sprintf(`{"name":"@opencode/cli","version":%q}`, version))
	}
	b.write(filepath.Join(pkg, "bin/opencode.exe"), "#!/bin/sh\ntouch "+b.home+"/ran\n")
	if err := os.Chmod(filepath.Join(pkg, "bin/opencode.exe"), 0o755); err != nil {
		b.t.Fatal(err)
	}
	p := filepath.Join(dir, "bin/opencode")
	if err := os.Symlink("../lib/node_modules/@opencode/cli/bin/opencode.exe", p); err != nil {
		b.t.Fatal(err)
	}
	return p
}

func (b *linkBox) place() string { return filepath.Join(b.home, ".config/opencode/plugins/lem-agent") }

func (b *linkBox) mkdir(dir string) {
	b.t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		b.t.Fatal(err)
	}
}

func (b *linkBox) symlink(to, at string) {
	b.t.Helper()
	if err := os.Symlink(to, at); err != nil {
		b.t.Fatal(err)
	}
}

func (b *linkBox) do(a Action) *Plan {
	b.t.Helper()
	p, err := b.l.Plan(a)
	if err == nil {
		err = b.l.Apply(a, p.Digest)
	}
	if err != nil {
		b.t.Fatalf("%s: %v", a, err)
	}
	return p
}

func (b *linkBox) state(want State, why string) Status {
	b.t.Helper()
	st, err := b.l.Look()
	if err != nil || st.State != want || st.Why != why {
		b.t.Fatalf("state %+v, %v; want %s %s", st, err, want, why)
	}
	return st
}

// refused says that installing is, by every way in, and that nothing was written.
func (b *linkBox) refused(want Code) error {
	b.t.Helper()
	before := b.snapshot()
	_, err := b.l.Plan(Install)
	if err == nil || CodeOf(err) != want {
		b.t.Fatalf("plan: %v, want %s", err, want)
	}
	if err := b.l.Apply(Install, strings.Repeat("0", 64)); err == nil || CodeOf(err) != want {
		b.t.Fatalf("apply: %v, want %s", err, want)
	}
	if p, err := b.l.AddNow(); p != nil || err == nil || CodeOf(err) != want {
		b.t.Fatalf("AddNow: %v %v, want %s", p, err, want)
	}
	b.unchanged(before)
	return err
}

// One link is all there is of Lem's outside Lem's folder, to the plugin's files, and a removal takes
// out that and the folders made for it. The agent's settings are not touched.
func TestALinkIsAllThatIsAdded(t *testing.T) {
	for _, there := range []string{"", ".config", ".config/opencode", ".config/opencode/plugins", ".config/opencode/plugins/theirs"} {
		t.Run("there: "+there, func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			if there != "" {
				b.mkdir(filepath.Join(b.home, there))
			}
			if strings.Contains(there, "opencode") {
				b.write(filepath.Join(b.home, ".config/opencode/opencode.jsonc"), "{ // mine\n}")
			}
			b.state(NotInstalled, "")
			before := b.snapshot()
			p := b.do(Install)
			if p.Link != b.place() || p.Folder != filepath.Join(b.Lib, "agent/opencode") || len(p.Files) != 3 {
				t.Fatalf("the plan: %+v", p)
			}
			if to, err := os.Readlink(b.place()); err != nil || to != p.Folder {
				t.Fatalf("the link: %q %v", to, err)
			}
			for name, want := range agentplugin.OpenCode() {
				if got := b.read(filepath.Join(b.place(), name)); got != string(want) {
					t.Errorf("%s is not the plugin's", name)
				}
			}
			b.state(Installed, "")
			after := b.snapshot()
			for name, was := range before {
				if after[name] != was {
					t.Errorf("%s was changed", name)
				}
			}
			for name := range after {
				ours := strings.HasPrefix(name, b.Lib) || strings.HasPrefix(b.place(), name)
				if _, was := before[name]; !was && !ours {
					t.Errorf("%s was added", name)
				}
			}
			if _, err := b.l.RemoveNow(); err != nil {
				t.Fatal(err)
			}
			b.unchanged(before)
			b.do(Install)
			b.do(Remove)
			if left, err := os.ReadDir(filepath.Join(b.Lib, "agent")); err != nil || len(left) != 1 || left[0].Name() != "opencode.removed" {
				t.Fatalf("Lem's folder holds %v: %v", left, err)
			}
		})
	}
}

// What the user put beside the link stays, with the folders it is in.
func TestAFolderLemMadeAndTheUserUsed(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	b.do(Install)
	mine := filepath.Join(filepath.Dir(b.place()), "mine.js")
	b.write(mine, "mine")
	b.do(Remove)
	if b.read(mine) != "mine" {
		t.Fatal("changed")
	}
	if _, err := os.Lstat(b.place()); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("the link is still there")
	}
}

// Whatever has the link's name and is not Lem's stays: installing refuses, and removing takes out
// Lem's own part alone.
func TestNeverOverWhatLemDidNotMake(t *testing.T) {
	for name, plant := range map[string]func(b *linkBox){
		"a file":            func(b *linkBox) { b.write(b.place(), "mine") },
		"a folder":          func(b *linkBox) { b.mkdir(b.place()); b.write(filepath.Join(b.place(), "tui.js"), "mine") },
		"an empty folder":   func(b *linkBox) { b.mkdir(b.place()) },
		"a link elsewhere":  func(b *linkBox) { b.symlink(filepath.Join(b.home, "npm"), b.place()) },
		"a link to nothing": func(b *linkBox) { b.symlink("gone", b.place()) },
		"a link below ours": func(b *linkBox) { b.symlink(filepath.Join(b.Lib, "agent/opencode/tui.js"), b.place()) },
	} {
		t.Run(name, func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			b.mkdir(filepath.Dir(b.place()))
			before := b.snapshot()
			plant(b)
			err := b.refused(CodeConflict)
			if !strings.Contains(err.Error(), b.place()) {
				t.Errorf("it does not say what is there: %v", err)
			}
			b.state(NotInstalled, "conflict")
			if _, err := b.l.Plan(Remove); CodeOf(err) != CodeNotInstalled {
				t.Fatalf("removing: %v", err)
			}

			// The same put there after Lem's, in its place.
			if err := os.RemoveAll(b.place()); err != nil {
				t.Fatal(err)
			}
			b.unchanged(before)
			b.do(Install)
			if err := os.Remove(b.place()); err != nil {
				t.Fatal(err)
			}
			plant(b)
			if done, err := b.l.Refresh(); done || err != nil {
				t.Fatalf("refreshed: %v %v", done, err)
			}
			now := b.snapshot()
			if p, err := b.l.RemoveNow(); err != nil || p.Link != "" {
				t.Fatalf("removing: %+v %v", p, err)
			}
			for at, was := range now {
				if got := b.snapshot()[at]; got != was && !strings.HasPrefix(at, b.Lib) {
					t.Errorf("%s was changed", at)
				}
			}
			if _, err := os.Lstat(filepath.Join(b.Lib, "agent")); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("Lem's own part is still there: %v", err)
			}
		})
	}
}

// The folder of the settings may be a link, as people keep theirs elsewhere; the folder of the
// plugins may not lead anywhere, within the settings included.
func TestTheWayToTheLink(t *testing.T) {
	t.Run("settings elsewhere", func(t *testing.T) {
		b := newLinkBox(t, "2.6.7")
		dot := filepath.Join(b.home, "dotfiles/opencode")
		b.mkdir(dot)
		b.mkdir(filepath.Join(b.home, ".config"))
		b.symlink("../dotfiles/opencode", filepath.Join(b.home, ".config/opencode"))
		before := b.snapshot()
		b.do(Install)
		if _, err := os.Readlink(filepath.Join(dot, "plugins/lem-agent")); err != nil {
			t.Fatal(err)
		}
		b.state(Installed, "")
		if _, err := b.l.RemoveNow(); err != nil {
			t.Fatal(err)
		}
		b.unchanged(before)
	})
	for name, to := range map[string]string{"outside": "../../outside", "inside": "own", "nothing": "gone"} {
		t.Run("plugins lead "+name, func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			b.mkdir(filepath.Join(b.home, ".config/opencode/own"))
			b.mkdir(filepath.Join(b.home, "outside"))
			b.symlink(to, filepath.Dir(b.place()))
			b.refused(CodeUnsafe)
			b.state(NotInstalled, "unsafe")
		})
	}
	t.Run("settings lead to nothing", func(t *testing.T) {
		b := newLinkBox(t, "2.6.7")
		b.mkdir(filepath.Join(b.home, ".config"))
		b.symlink("gone", filepath.Join(b.home, ".config/opencode"))
		b.refused(CodeUnsafe)
	})
	t.Run("plugins is a file", func(t *testing.T) {
		b := newLinkBox(t, "2.6.7")
		b.mkdir(filepath.Join(b.home, ".config/opencode"))
		b.write(filepath.Dir(b.place()), "mine")
		b.refused(CodeUnsafe)
	})
	t.Run("another user's", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("non-root only")
		}
		b := newLinkBox(t, "2.6.7")
		b.mkdir(filepath.Join(b.home, ".config"))
		b.symlink("/usr/share", filepath.Join(b.home, ".config/opencode"))
		b.refused(CodeUnsafe)
	})
	t.Run("read-only", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("non-root only")
		}
		b := newLinkBox(t, "2.6.7")
		dir := filepath.Dir(b.place())
		b.mkdir(dir)
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(dir, 0o700) }()
		before := b.snapshot()
		if p, err := b.l.AddNow(); p != nil || CodeOf(err) != CodeUnsafe {
			t.Fatalf("%v %v", p, err)
		}
		b.unchanged(before)
	})
}

// The planted race: what is on the way changes between the look and the write. Nothing is written
// over it, through it or beside it, and nothing of Lem's stays.
func TestTheWayChangesMeanwhile(t *testing.T) {
	outside := func(b *linkBox) string { return filepath.Join(b.home, "outside") }
	swap := func(b *linkBox) {
		dir := filepath.Dir(b.place())
		_ = os.Rename(dir, dir+"-was")
		b.symlink(outside(b), dir)
	}
	for name, c := range map[string]struct {
		made bool // the folder is there before
		do   func(b *linkBox)
	}{
		"a file comes":              {true, func(b *linkBox) { b.write(b.place(), "mine") }},
		"a link comes":              {true, func(b *linkBox) { b.symlink(outside(b), b.place()) }},
		"plugins becomes a link":    {true, swap},
		"plugins comes, a link":     {false, swap},
		"plugins comes, and is new": {false, func(b *linkBox) { b.mkdir(filepath.Dir(b.place())) }},
	} {
		t.Run(name, func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			b.mkdir(outside(b))
			b.mkdir(filepath.Join(b.home, ".config/opencode"))
			if c.made {
				b.mkdir(filepath.Dir(b.place()))
			}
			p, err := b.l.Plan(Install)
			if err != nil {
				t.Fatal(err)
			}
			var planted map[string]string
			beforeLink = func() { c.do(b); planted = b.snapshot() }
			defer func() { beforeLink = nil }()
			if err := b.l.Apply(Install, p.Digest); CodeOf(err) != CodeChanged && CodeOf(err) != CodeUnsafe {
				t.Fatalf("%v", err)
			}
			delete(planted, filepath.Join(b.Lib, "agent")) // the lock's, gone with it
			b.unchanged(planted)
		})
	}
	t.Run("plugins becomes a link as it is opened", func(t *testing.T) {
		b := newLinkBox(t, "2.6.7")
		dir := filepath.Dir(b.place())
		b.mkdir(dir)
		b.mkdir(filepath.Join(filepath.Dir(dir), "own"))
		beforeOpen = func(path string) {
			if path == dir {
				_ = os.Remove(dir)
				b.symlink("own", dir)
			}
		}
		defer func() { beforeOpen = nil }()
		if _, err := b.l.Plan(Install); CodeOf(err) != CodeChanged {
			t.Fatalf("%v", err)
		}
	})
	for name, plant := range map[string]func(b *linkBox){
		"a file":                 func(b *linkBox) { b.write(b.place(), "mine") },
		"another program's link": func(b *linkBox) { b.symlink(outside(b), b.place()) },
		"a link to nothing":      func(b *linkBox) { b.symlink("gone", b.place()) },
	} {
		t.Run("removing, "+name+" in its place", func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			b.mkdir(outside(b))
			b.do(Install)
			p, err := b.l.Plan(Remove)
			if err != nil {
				t.Fatal(err)
			}
			var planted map[string]string
			beforeLink = func() { _ = os.Remove(b.place()); plant(b); planted = b.snapshot() }
			defer func() { beforeLink = nil }()
			if err := b.l.Apply(Remove, p.Digest); CodeOf(err) != CodeChanged {
				t.Fatalf("%v", err)
			}
			delete(planted, filepath.Join(b.Lib, "agent/opencode.removed")) // a removal refused is no no
			b.unchanged(planted)
		})
	}
	t.Run("removing", func(t *testing.T) {
		b := newLinkBox(t, "2.6.7")
		b.mkdir(outside(b))
		theirs := filepath.Join(outside(b), "lem-agent")
		b.symlink(filepath.Join(b.Lib, "agent/opencode"), theirs)
		b.do(Install)
		p, err := b.l.Plan(Remove)
		if err != nil {
			t.Fatal(err)
		}
		beforeLink = func() { swap(b) }
		defer func() { beforeLink = nil }()
		if err := b.l.Apply(Remove, p.Digest); err == nil {
			t.Fatal("removed through a link")
		}
		if _, err := os.Lstat(theirs); err != nil {
			t.Fatalf("what the link led to is gone: %v", err)
		}
	})
}

// The planted attack: a yes to one thing used for another.
func TestAYesToALinkIsToExactlyIt(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	b.mkdir(filepath.Dir(b.place()))
	p, err := b.l.Plan(Install)
	if err != nil {
		t.Fatal(err)
	}
	try := func(what string, a Action, digest string, want Code) {
		t.Helper()
		before := b.snapshot()
		if err := b.l.Apply(a, digest); CodeOf(err) != want {
			t.Fatalf("%s: %v", what, err)
		}
		b.unchanged(before)
	}
	try("no yes at all", Install, "", CodeChanged)
	try("a made-up one", Install, strings.Repeat("a", 64), CodeChanged)
	files := b.l.Plugin
	b.l.Plugin = map[string][]byte{"tui.js": []byte("//")}
	try("another plugin", Install, p.Digest, CodeChanged)
	b.l.Plugin = files
	_ = os.Remove(filepath.Dir(b.place()))
	try("the folder went", Install, p.Digest, CodeChanged)
	b.mkdir(filepath.Dir(b.place()))
	config := b.l.ConfigDir
	b.l.ConfigDir = filepath.Join(b.home, "other")
	try("another place", Install, p.Digest, CodeChanged)
	b.l.ConfigDir = config
	if err := b.l.Apply(Install, p.Digest); err != nil {
		t.Fatalf("the same thing as was shown: %v", err)
	}
	try("a yes to installing, for removing", Remove, p.Digest, CodeChanged)
}

// The same path, which leads to another folder than when the yes was given.
func TestAYesToALinkIsToWhereItsFolderLeads(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	config := filepath.Join(b.home, ".config/opencode")
	b.mkdir(filepath.Dir(config))
	leads := func(to string) {
		t.Helper()
		b.mkdir(filepath.Join(b.home, to, "plugins"))
		_ = os.Remove(config)
		b.symlink(filepath.Join(b.home, to), config)
	}
	leads("one")
	p, err := b.l.Plan(Install)
	if err != nil {
		t.Fatal(err)
	}
	leads("two")
	before := b.snapshot()
	if err := b.l.Apply(Install, p.Digest); CodeOf(err) != CodeChanged {
		t.Fatalf("%v", err)
	}
	b.unchanged(before)
}

// What a person is told to run next is what they asked for: adding is no way to remove.
func TestARefusalSaysWhatToRunNext(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	b.do(Install)
	dir := filepath.Dir(b.place())
	if err := os.Rename(dir, dir+"-was"); err != nil {
		t.Fatal(err)
	}
	b.symlink(dir+"-was", dir)
	const add, remove = "lem plugin add opencode", "lem plugin remove opencode"
	says := func(what string, err error, want, not string) {
		t.Helper()
		if CodeOf(err) != CodeUnsafe || !strings.Contains(err.Error(), dir) || !strings.Contains(err.Error(), want) || not != "" && strings.Contains(err.Error(), not) {
			t.Errorf("%s: %v", what, err)
		}
	}
	_, err := b.l.Plan(Install)
	says("installing", err, "make it a folder, then run "+add, remove)
	_, err = b.l.Plan(Remove)
	says("removing", err, "make it a folder, then run "+remove, add)
	says("removing, with a yes", b.l.Apply(Remove, "x"), "then run "+remove, add)
	_, err = b.l.RemoveNow()
	says("uninstalling", err, "", "lem plugin")
	b.state(Broken, WhyFolder)
}

// OpenCode is found and its version told without a run of it. Too old is refused with what to do;
// one whose version cannot be told is not known to be.
func TestOpenCodesVersion(t *testing.T) {
	b := newLinkBox(t, "2.6.6")
	if err := b.refused(CodeOldAgent); !strings.Contains(err.Error(), "OpenCode 2.6.6 is too old") || !strings.Contains(err.Error(), "2.6.7 or later") {
		t.Fatalf("%v", err)
	}
	const needs = "needs OpenCode 2.6.7 or later"
	if st := b.state(NotInstalled, "old_agent"); st.Note != needs {
		t.Errorf("%q", st.Note)
	}
	old := b.l.Programs[0]

	unknown := b.opencode(filepath.Join(b.home, "own"), "unknown")
	for _, programs := range [][]string{{unknown}, {old, unknown}, {old, b.opencode(filepath.Join(b.home, "new"), "2.10.0")}} {
		b.l.Programs = programs
		if p, err := b.l.AddNow(); p == nil || err != nil {
			t.Fatalf("%v: %v %v", programs, p, err)
		}
		st := b.state(Installed, "")
		if told := st.Version != ""; st.Note != "" || told != (st.Version == "2.10.0") {
			t.Errorf("%v: %+v", programs, st)
		}
		b.l.Programs = []string{old} // gone back to since
		if st := b.state(Broken, WhyOld); st.Note != needs {
			t.Errorf("%q", st.Note)
		}
		if _, err := b.l.RemoveNow(); err != nil {
			t.Fatal(err)
		}
	}
	b.write(filepath.Join(b.home, "own/lib/node_modules/@opencode/cli/package.json"), `{"name":"tools","version":"9.9.9"}`)
	b.l.Programs = []string{unknown}
	if p := b.l.find(); !p.found || p.version != "" {
		t.Errorf("another package's version is taken for OpenCode's: %+v", p)
	}
	if _, err := os.Stat(filepath.Join(b.home, "ran")); err == nil {
		t.Fatal("opencode was run")
	}
}

// Each of OpenCode's installers leaves the version somewhere else, its own in the program alone.
func TestOpenCodesVersionByInstaller(t *testing.T) {
	const at = "/$bunfs/root/"
	built := func(version string) string {
		return `import{zt}from"` + at + `chunk.js";var Fn="latest",Si="` + version + `",$L="latest",Tg="cli";var a="9.9.9",b="beta"`
	}
	pkg := func(name, version string) string { return `{"name":"` + name + `","version":"` + version + `"}` }
	const npm, bun, v1, cellar = "npm/lib/node_modules/@opencode/cli/", ".bun/install/global/node_modules/@opencode/cli/", "npm/lib/node_modules/opencode-ai/", "homebrew/Cellar/opencode/"
	for name, c := range map[string]struct {
		files      map[string]string // the first is the program
		program    string
		link, want string
	}{
		"its own": {map[string]string{".opencode/bin/opencode": built("2.6.6")}, ".opencode/bin/opencode", "", "2.6.6"},
		"its own, beside other packages": {map[string]string{".opencode/bin/opencode": built("2.6.6"), ".opencode/package.json": pkg("tools", "9.9.9")},
			".opencode/bin/opencode", "", "2.6.6"},
		"its own, of a build that says it otherwise": {map[string]string{".opencode/bin/opencode": `var a="2.6.6";b="latest"`}, ".opencode/bin/opencode", "", ""},
		"its own, of a preview":                      {map[string]string{".opencode/bin/opencode": built("0.0.0-beta-17236")}, ".opencode/bin/opencode", "", ""},
		"npm":                                        {map[string]string{npm + "bin/opencode.exe": "", npm + "package.json": pkg("@opencode/cli", "2.6.6")}, npm + "bin/opencode.exe", "npm/bin/opencode", "2.6.6"},
		"npm, version 1":                             {map[string]string{v1 + "bin/opencode.exe": "", v1 + "package.json": pkg("opencode-ai", "1.19.6")}, v1 + "bin/opencode.exe", "npm/bin/opencode", "1.19.6"},
		"bun":                                        {map[string]string{bun + "bin/opencode.exe": "", bun + "package.json": pkg("@opencode/cli", "2.6.6")}, bun + "bin/opencode.exe", ".bun/bin/opencode", "2.6.6"},
		"Homebrew":                                   {map[string]string{cellar + "2.5.1/bin/opencode": ""}, cellar + "2.5.1/bin/opencode", "homebrew/bin/opencode", "2.5.1"},
		"Homebrew, built anew":                       {map[string]string{cellar + "2.5.1_2/bin/opencode": ""}, cellar + "2.5.1_2/bin/opencode", "homebrew/bin/opencode", "2.5.1"},
		"a folder like Homebrew's":                   {map[string]string{"apps/opencode/2.5.1/bin/opencode": ""}, "apps/opencode/2.5.1/bin/opencode", "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			b := newLinkBox(t, "")
			for file, text := range c.files {
				b.mkdir(filepath.Dir(filepath.Join(b.home, file)))
				b.write(filepath.Join(b.home, file), text)
			}
			program := filepath.Join(b.home, c.program)
			if err := os.Chmod(program, 0o755); err != nil {
				t.Fatal(err)
			}
			if c.link != "" {
				b.mkdir(filepath.Dir(filepath.Join(b.home, c.link)))
				b.symlink(program, filepath.Join(b.home, c.link))
				program = filepath.Join(b.home, c.link)
			}
			b.l.Programs = []string{program}
			if p := b.l.find(); !p.found || p.version != c.want {
				t.Errorf("%+v, want %q", p, c.want)
			}
		})
	}
}

// The program is read a part at a time, and what is looked for may lie across two of them.
func TestTheVersionInsideIsFoundWhereverItIs(t *testing.T) {
	const said = `="2.6.6",GL="latest"`
	for at := 1<<20 - len(said) - 1; at <= 1<<20+1; at++ {
		if got, err := openCodeInside(strings.NewReader(strings.Repeat("x", at) + said)); got != "2.6.6" || err != nil {
			t.Fatalf("at %d: %q, %v", at, got, err)
		}
	}
	for _, none := range []string{"", "x", strings.Repeat("x", 3<<20)} {
		if got, err := openCodeInside(strings.NewReader(none)); got != "" || err != nil {
			t.Fatalf("%q, %v", got, err)
		}
	}
}

// The program is read once, however often an engine finds it too old, and again once it is another,
// though of the same size and time of writing, as OpenCode's installer leaves them.
func TestAProgramIsReadOnce(t *testing.T) {
	b := newLinkBox(t, "")
	program := filepath.Join(b.home, ".opencode/bin/opencode")
	b.mkdir(filepath.Dir(program))
	b.l.Programs = []string{program}
	reads := 0
	b.l.inside = func(r io.Reader) (string, error) { reads++; return openCodeInside(r) }
	put := func(version string) {
		t.Helper()
		_ = os.Remove(program)
		b.write(program, `="`+version+`",GL="latest"`)
		if err := errors.Join(os.Chmod(program, 0o755), os.Chtimes(program, time.Unix(1, 0), time.Unix(1, 0))); err != nil {
			t.Fatal(err)
		}
	}
	put("2.6.6")
	for range 3 {
		b.l.seen = nil
		if p, err := b.l.AddNow(); p != nil || CodeOf(err) != CodeOldAgent {
			t.Fatalf("%v %v", p, err)
		}
	}
	b.l.seen = nil
	b.state(NotInstalled, "old_agent")
	if reads != 1 {
		t.Fatalf("read %d times", reads)
	}
	kept := filepath.Join(b.Lib, "agent/opencode.programs")
	was := b.read(kept)
	b.l.seen = nil
	b.write(kept, strings.Replace(was, "2.6.6", "9.x", 1))
	if st := b.state(NotInstalled, "old_agent"); st.Version != "2.6.6" {
		t.Fatalf("what is no version is taken for one: %q", st.Version)
	}
	b.write(kept, was)
	put("2.6.5")
	if st := b.state(NotInstalled, "old_agent"); st.Version != "2.6.5" {
		t.Fatalf("another file: %q", st.Version)
	}
	put("2.6.6")
	if p, err := b.l.AddNow(); p != nil || CodeOf(err) != CodeOldAgent {
		t.Fatalf("%v %v", p, err)
	}
	// Written over in place: the same file, until the system's clock gives it another time of change.
	stat := func() (st unix.Stat_t) {
		if err := unix.Stat(program, &st); err != nil {
			t.Fatal(err)
		}
		return st
	}
	before, after := stat(), stat()
	for after.Ctim == before.Ctim {
		b.write(program, `="2.6.7",GL="latest"`)
		if err := os.Chtimes(program, time.Unix(1, 0), time.Unix(1, 0)); err != nil {
			t.Fatal(err)
		}
		after = stat()
	}
	if after.Ino != before.Ino || after.Size != before.Size || after.Mtim != before.Mtim {
		t.Fatalf("not the same file: %+v %+v", before, after)
	}
	if p, err := b.l.AddNow(); p == nil || err != nil {
		t.Fatalf("%v %v", p, err)
	}
	b.state(Installed, "")
	if _, err := b.l.RemoveNow(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(b.Lib, "agent")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lem's folder keeps %v", err)
	}
}

// An agent that updates itself under a running engine is read again once, not for every look, and so
// is one that tells no version.
func TestARunningEngineReadsAProgramOnce(t *testing.T) {
	b := newLinkBox(t, "")
	program := filepath.Join(b.home, ".opencode/bin/opencode")
	b.mkdir(filepath.Dir(program))
	b.l.Programs = []string{program}
	reads := 0
	b.l.inside = func(r io.Reader) (string, error) { reads++; return openCodeInside(r) }
	for i, c := range []struct{ text, version string }{
		{`="2.6.7",GL="latest"`, "2.6.7"},
		{`="2.6.8",GL="latest"`, "2.6.8"},
		{"of another channel", ""},
	} {
		_ = os.Remove(program)
		b.write(program, c.text)
		if err := os.Chmod(program, 0o755); err != nil {
			t.Fatal(err)
		}
		for range 3 {
			if st, err := b.l.Look(); err != nil || st.Version != c.version {
				t.Fatalf("%+v, %v, want %q", st, err, c.version)
			}
		}
		if reads != i+1 {
			t.Fatalf("%q: read %d times, want %d", c.text, reads, i+1)
		}
	}
}

// A read the disk cut short says nothing of the program.
func TestAReadCutShortIsNotRemembered(t *testing.T) {
	b := newLinkBox(t, "")
	program := filepath.Join(b.home, ".opencode/bin/opencode")
	b.mkdir(filepath.Dir(program))
	b.write(program, `="2.6.7",GL="latest"`)
	if err := os.Chmod(program, 0o755); err != nil {
		t.Fatal(err)
	}
	b.l.Programs = []string{program}
	bad := true
	b.l.inside = func(r io.Reader) (string, error) {
		if bad {
			r = io.MultiReader(io.LimitReader(r, 4), iotest.ErrReader(syscall.EIO))
		}
		return openCodeInside(r)
	}
	if p := b.l.find(); p.version != "" || len(b.l.seen) != 0 {
		t.Fatalf("%q, %v", p.version, b.l.seen)
	}
	bad = false
	if p := b.l.find(); p.version != "2.6.7" {
		t.Fatalf("%q", p.version)
	}
}

// A version manager has a folder for each version, and an engine runs for months.
func TestAProgramThatIsGoneIsForgotten(t *testing.T) {
	b := newLinkBox(t, "")
	at := filepath.Join(b.home, "opencode")
	b.l.Programs = []string{at}
	for i := range 20 {
		program := filepath.Join(b.home, "versions", strconv.Itoa(i), "opencode")
		b.mkdir(filepath.Dir(program))
		b.write(program, `="2.7.`+strconv.Itoa(i)+`",GL="latest"`)
		if err := os.Chmod(program, 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(at)
		b.symlink(program, at)
		if p := b.l.find(); p.version != "2.7."+strconv.Itoa(i) || len(b.l.seen) != 1 {
			t.Fatalf("%q, %d remembered", p.version, len(b.l.seen))
		}
		if err := os.RemoveAll(filepath.Dir(program)); err != nil {
			t.Fatal(err)
		}
	}
}

// Every open page's list looks, while an update may be adding the plugin.
func TestManyLookAtOnce(t *testing.T) {
	b := newLinkBox(t, "")
	program := filepath.Join(b.home, ".opencode/bin/opencode")
	b.mkdir(filepath.Dir(program))
	b.write(program, `="2.6.7",GL="latest"`)
	if err := os.Chmod(program, 0o755); err != nil {
		t.Fatal(err)
	}
	b.l.Programs = []string{program}
	reads := 0
	b.l.inside = func(r io.Reader) (string, error) { reads++; return openCodeInside(r) }
	agents := Agents{Links: []*Link{b.l}}
	var all sync.WaitGroup
	for i := range 16 {
		all.Go(func() {
			for range 50 {
				agents.Ready()
				if i == 0 {
					_, _ = b.l.AddNow()
				}
			}
		})
	}
	all.Wait()
	if got := agents.Ready(); !slices.Equal(got, []string{OpenCode}) || reads != 1 {
		t.Fatalf("%v, read %d times", got, reads)
	}
}

// The plugin holds to a version as well, for where the installer cannot tell it.
func TestTheFloorIsThePluginsOwn(t *testing.T) {
	want := "const MIN_VERSION = [" + strings.ReplaceAll(links[0].min, ".", ", ") + "]"
	if !strings.Contains(string(agentplugin.OpenCode()["tui.js"]), want) {
		t.Fatalf("tui.js does not say %s", want)
	}
}

// The planted attack: a program called opencode where another user can put one, in a folder on the
// way or where a link on the way leads.
func TestAnAgentOthersCouldHavePut(t *testing.T) {
	for name, c := range map[string]struct {
		plant func(b *linkBox) (program, shared string)
		safe  bool
	}{
		"in one's own": {func(b *linkBox) (string, string) { return b.l.Programs[0], "" }, true},
		"anyone writes the folder": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "npm/bin")
			_ = os.Chmod(dir, 0o777)
			return b.l.Programs[0], dir
		}, false},
		"as /tmp, with the program in it": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "npm/bin")
			_ = os.Chmod(dir, 0o777|os.ModeSticky)
			return b.l.Programs[0], dir
		}, false},
		"as /tmp, above one's own": {func(b *linkBox) (string, string) {
			_ = os.Chmod(filepath.Join(b.home, "npm"), 0o777|os.ModeSticky)
			return b.l.Programs[0], ""
		}, true},
		"anyone writes above it": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "npm")
			_ = os.Chmod(dir, 0o777)
			return b.l.Programs[0], dir
		}, false},
		"where its link leads": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "npm/lib/node_modules/@opencode/cli/bin")
			_ = os.Chmod(dir, 0o777)
			return b.l.Programs[0], dir
		}, false},
		"where the first of two links leads": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "shared")
			b.mkdir(dir)
			b.symlink(b.l.Programs[0], filepath.Join(dir, "opencode"))
			_ = os.Chmod(dir, 0o777)
			b.symlink(filepath.Join(dir, "opencode"), filepath.Join(b.home, "opencode"))
			return filepath.Join(b.home, "opencode"), dir
		}, false},
		"where a link of a folder on the way leads": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "shared")
			b.mkdir(dir)
			b.symlink(filepath.Join(b.home, "npm/bin"), filepath.Join(dir, "cur"))
			_ = os.Chmod(dir, 0o777)
			b.symlink("shared/cur", filepath.Join(b.home, "bin"))
			return filepath.Join(b.home, "bin/opencode"), dir
		}, false},
		"links of folders, all one's own": {func(b *linkBox) (string, string) {
			b.mkdir(filepath.Join(b.home, "tools"))
			b.symlink("../npm/lib/../bin", filepath.Join(b.home, "tools/cur"))
			b.symlink("tools/cur", filepath.Join(b.home, "bin"))
			return filepath.Join(b.home, "bin/opencode"), ""
		}, true},
		"the program itself": {func(b *linkBox) (string, string) {
			dir := filepath.Join(b.home, "npm/lib/node_modules/@opencode/cli/bin")
			_ = os.Chmod(filepath.Join(dir, "opencode.exe"), 0o777)
			return b.l.Programs[0], dir
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			b := newLinkBox(t, "2.6.7")
			program, shared := c.plant(b)
			b.l.Programs = []string{program}
			if c.safe {
				if p, err := b.l.AddNow(); p == nil || err != nil {
					t.Fatalf("%v %v", p, err)
				}
				return
			}
			if err := b.refused(CodeUnsafe); !strings.Contains(err.Error(), shared) {
				t.Errorf("it does not say where: %v", err)
			}
			// One of the user's own beside it counts.
			b.l.Programs = append(b.l.Programs, b.opencode(filepath.Join(b.home, "mine"), "2.6.7"))
			if p, err := b.l.AddNow(); p == nil || err != nil {
				t.Fatalf("%v %v", p, err)
			}
		})
	}
}

// Only what PATH names in full: another entry would be a folder of wherever Lem was started.
func TestProgramsAreInFoldersNamedInFull(t *testing.T) {
	got := programs("/h", "::.:rel:../x:/abs:", "opencode")
	if !slices.Contains(got, "/abs/opencode") {
		t.Fatalf("%q", got)
	}
	for _, p := range got {
		if !filepath.IsAbs(p) {
			t.Errorf("%q", p)
		}
	}
}

// The planted attack: what stands where a version is read holds nothing up, and tells nothing.
func TestAVersionIsReadFromAFileAlone(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	pkg := filepath.Join(b.home, "npm/lib/node_modules/@opencode/cli/package.json")
	for name, plant := range map[string]func(){
		"a pipe": func() {
			if err := syscall.Mkfifo(pkg, 0o600); err != nil {
				t.Fatal(err)
			}
		},
		"a device": func() { b.symlink("/dev/zero", pkg) },
		"a folder": func() { b.mkdir(pkg) },
		"a file past the bound": func() {
			b.write(pkg, `{"name":"@opencode/cli","version":"9.9.9"}`+strings.Repeat(" ", 1<<20))
		},
	} {
		if err := os.RemoveAll(pkg); err != nil {
			t.Fatal(err)
		}
		plant()
		told := make(chan program, 1)
		go func() {
			if _, err := readRegular(pkg, 1<<20); err == nil {
				t.Errorf("%s: read", name)
			}
			told <- b.l.find().program
		}()
		select {
		case p := <-told:
			if !p.found || p.version != "" {
				t.Errorf("%s: %+v", name, p)
			}
		case <-time.After(20 * time.Second):
			t.Fatalf("%s: waits", name)
		}
	}
}

// A group is this user's alone when both files say so.
func TestClosedGroup(t *testing.T) {
	me := strconv.Itoa(os.Geteuid())
	const gid = 987654
	dir := t.TempDir()
	groups, users := groupFile, passwdFile
	groupFile, passwdFile = filepath.Join(dir, "group"), filepath.Join(dir, "passwd")
	defer func() { groupFile, passwdFile = groups, users }()
	mine := "ada:x:" + me + ":987654::/home/ada:/bin/sh\n"
	for name, c := range map[string]struct {
		group, passwd string
		want          bool
	}{
		"one's own":               {"ada:x:987654:\n", mine, true},
		"and named in it":         {"ada:x:987654:ada\n", mine, true},
		"another in it":           {"ada:x:987654:bob\n", mine, false},
		"another beside one":      {"ada:x:987654:ada,bob\n", mine, false},
		"another's own group too": {"ada:x:987654:\n", mine + "bob:x:987653:987654::/:/bin/sh\n", false},
		"a second line of it":     {"ada:x:987654:\nstaff:x:987654:bob\n", mine, false},
		"another name":            {"staff:x:987654:\n", mine, false},
		"not in the file":         {"wheel:x:0:\n", mine, false},
		"the user is not":         {"ada:x:987654:\n", "", false},
	} {
		for at, text := range map[string]string{groupFile: c.group, passwdFile: c.passwd} {
			if err := os.WriteFile(at, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if got := closedGroup(infoOf{mode: 0o775, uid: uint32(os.Geteuid()), gid: gid}); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

type infoOf struct {
	os.FileInfo
	mode     fs.FileMode
	uid, gid uint32
}

func (i infoOf) Mode() fs.FileMode { return i.mode }
func (i infoOf) Sys() any          { return &syscall.Stat_t{Uid: i.uid, Gid: i.gid} }

// Who else can write a folder, by its owner, its group and its mode.
func TestShared(t *testing.T) {
	const nobodys = 987654 // a user and a group that are not this one's
	me := uint32(os.Geteuid())
	for _, c := range []struct {
		mode     fs.FileMode
		uid, gid uint32
		want     bool
	}{
		{0o755, me, nobodys, false}, {0o755, 0, nobodys, false}, {0o775, me, 0, false},
		{0o775, me, nobodys, true}, {0o757, me, 0, true}, {0o700, nobodys, 0, true},
	} {
		if got := shared(infoOf{mode: c.mode, uid: c.uid, gid: c.gid}); got != c.want {
			t.Errorf("%o of %d, group %d: %v", c.mode, c.uid, c.gid, got)
		}
	}
}

// In a folder like /tmp the owner of a name can take it away, whoever that is.
func TestANameInAFolderOfEveryones(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o777|os.ModeSticky); err != nil {
		t.Fatal(err)
	}
	const nobodys = 987654
	if othersPut(dir, infoOf{uid: uint32(os.Geteuid())}, false) {
		t.Error("one's own")
	}
	if !othersPut(dir, infoOf{uid: nobodys}, false) {
		t.Error("another user's counts as one's own")
	}
}

// Unasked only where OpenCode is and the user has not said otherwise.
func TestAddNowOfALink(t *testing.T) {
	b := newLinkBox(t, "")
	add := func(want bool) {
		t.Helper()
		before := b.snapshot()
		p, err := b.l.AddNow()
		if err != nil || (p != nil) != want {
			t.Fatalf("%v %v, want a plan %v", p, err, want)
		}
		if !want {
			b.unchanged(before)
		}
	}
	add(false)
	b.state(NoAgent, "")
	b.mkdir(filepath.Join(b.home, ".config/opencode")) // left by one that is gone
	add(false)
	b.l.Programs = []string{b.opencode(filepath.Join(b.home, "npm"), "2.6.7")}
	add(true)
	add(false)
	if err := os.Remove(b.place()); err != nil { // the user's own way of taking it out
		t.Fatal(err)
	}
	b.state(NotInstalled, "")
	add(false)
	b.do(Install)
	b.state(Installed, "")
	b.do(Remove)
	add(false)
	if b.l.Place() != "" {
		t.Fatal("a removal's record is taken for the plugin")
	}
	b.do(Install)
	if b.l.Place() != b.place() {
		t.Fatalf("%q", b.l.Place())
	}
}

// A no to plugins is to every agent's, until the user adds one: then that one is there to stay, and
// the others are still not added.
func TestDecline(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	b.Programs = []string{b.claude("2.1.1000")}
	b.write(b.file(), "{}")
	if err := Decline(b.Lib); err != nil {
		t.Fatal(err)
	}
	before := b.snapshot()
	b.addNow(false)
	if p, err := b.l.AddNow(); p != nil || err != nil {
		t.Fatalf("%v %v", p, err)
	}
	b.unchanged(before)
	b.do(Install)
	b.state(Installed, "")
	b.addNow(false)
	b.l.Plugin["tui.js"] = append(b.l.Plugin["tui.js"], ' ')
	if done, err := b.l.Refresh(); !done || err != nil {
		t.Fatalf("%v %v", done, err)
	}
	b.state(Installed, "")
	if _, err := b.l.RemoveNow(); err != nil {
		t.Fatal(err)
	}
	if err := ForgetDecline(b.Lib); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(b.Lib, "agent")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lem's folder keeps %v", err)
	}
	b.addNow(true)
}

// killedAt runs do as if the process was killed at its nth step, and says whether it got that far.
func killedAt(n int, do func()) (killed bool) {
	type kill struct{}
	step := func() {
		if n--; n == 0 {
			panic(kill{})
		}
	}
	beforePut, beforeLink, beforeReplace = step, step, step
	defer func() {
		beforePut, beforeLink, beforeReplace = nil, nil, nil
		if r := recover(); r != nil {
			if _, killed = r.(kill); !killed {
				panic(r)
			}
		}
	}()
	do()
	return false
}

// Wherever an adding is cut short, the next one makes it whole, and what the user takes away by hand
// after that stays away. Wherever a removal is, it is the user's no.
func TestCutShort(t *testing.T) {
	type agent struct {
		Agent
		b      *linkBox
		byHand func()
	}
	agents := map[string]func(t *testing.T) agent{
		"link": func(t *testing.T) agent {
			b := newLinkBox(t, "2.6.7")
			return agent{b.l, b, func() { _ = os.Remove(b.place()) }}
		},
		"settings": func(t *testing.T) agent {
			b := newLinkBox(t, "")
			b.Programs = []string{b.claude("2.1.1000")}
			b.write(b.file(), "{}\n")
			return agent{b.Setup, b, func() { b.write(b.file(), "{}\n") }}
		},
	}
	state := func(a agent) State {
		t.Helper()
		st, err := a.Look()
		if err != nil {
			t.Fatal(err)
		}
		return st.State
	}
	add := func(a agent) {
		t.Helper()
		if _, err := a.AddNow(); err != nil {
			t.Fatal(err)
		}
	}
	for name, make := range agents {
		steps := 0
		for n := 1; ; n++ {
			a := make(t)
			before := a.b.snapshot()
			if !killedAt(n, func() { add(a) }) {
				break
			}
			steps = n
			add(a)
			if got := state(a); got != Installed {
				t.Fatalf("%s: an adding killed at step %d is %s after the next", name, n, got)
			}
			a.byHand()
			add(a)
			if got := state(a); got != NotInstalled {
				t.Fatalf("%s: killed at step %d, and taken away by hand since: %s", name, n, got)
			}
			if _, err := a.RemoveNow(); err != nil {
				t.Fatal(err)
			}
			a.b.unchanged(before)
		}
		if steps < 4 {
			t.Fatalf("%s: only %d steps", name, steps)
		}
		for n := 2; ; n++ {
			a := make(t)
			add(a)
			p, err := a.Plan(Remove)
			if err != nil {
				t.Fatal(err)
			}
			if !killedAt(n, func() { err = a.Apply(Remove, p.Digest) }) {
				if err != nil || n == 2 {
					t.Fatalf("%s: %v, %d steps", name, err, n-1)
				}
				break
			}
			was := state(a)
			add(a)
			if got := state(a); got != was {
				t.Fatalf("%s: a removal killed at step %d: %s, then %s", name, n, was, got)
			}
		}
	}
}

// A newer engine replaces the files alone, and nothing where the user took them or the link away.
func TestRefreshOfALink(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	refresh := func(want bool) {
		t.Helper()
		before := b.snapshot()
		done, err := b.l.Refresh()
		if err != nil || done != want {
			t.Fatalf("refreshed %v, %v", done, err)
		}
		if !want {
			b.unchanged(before)
		}
	}
	refresh(false)
	b.do(Install)
	refresh(false)
	b.l.Plugin = map[string][]byte{"tui.js": []byte("// 2"), "new.js": []byte("//")}
	b.state(Outdated, "")
	refresh(true)
	b.state(Installed, "")
	if names, _ := filepath.Glob(filepath.Join(b.place(), "*")); len(names) != 2 {
		t.Fatalf("the files are %v", names)
	}
	js := filepath.Join(b.place(), "tui.js")
	b.write(js, "// edited")
	b.state(Broken, WhyFiles)
	refresh(true)
	record := filepath.Join(b.Lib, "agent/opencode.json")
	kept := b.read(record)
	for _, no := range []string{"{}", strings.Replace(kept, `"link":"`, `"link":"/x`, 1), strings.Replace(kept, "lem-agent", "else", 1)} {
		b.write(record, no)
		b.l.Plugin["tui.js"] = append(b.l.Plugin["tui.js"], ' ')
		refresh(false)
	}
	_ = os.Remove(record)
	b.state(Broken, WhyRecord)
	refresh(false)
	b.do(Install)
	_ = os.RemoveAll(filepath.Join(b.Lib, "agent/opencode"))
	b.l.Plugin["tui.js"] = append(b.l.Plugin["tui.js"], ' ')
	refresh(false)
	b.do(Install)
	b.state(Installed, "")
}

// One agent's plugin is nothing to another's: what a Lem that knows Claude Code alone reads and
// removes is as it would be without OpenCode.
func TestTheAgentsAreApart(t *testing.T) {
	b := newLinkBox(t, "2.6.7")
	b.write(b.file(), "{}")
	b.box.do(Install)
	before := b.snapshot()
	b.do(Install)
	b.box.state(Installed, "")
	if _, err := b.l.RemoveNow(); err != nil {
		t.Fatal(err)
	}
	b.unchanged(before)
	b.do(Install)
	if _, err := b.RemoveNow(); err != nil {
		t.Fatal(err)
	}
	b.state(Installed, "")
}

func TestWhereOpenCodesPluginsAre(t *testing.T) {
	for want, env := range map[string]map[string]string{
		"/h/.config/opencode": {"OPENCODE_CONFIG_DIR": "rel", "XDG_CONFIG_HOME": "rel"},
		"/x/opencode":         {"XDG_CONFIG_HOME": "/x"},
		"/own":                {"XDG_CONFIG_HOME": "/x", "OPENCODE_CONFIG_DIR": "/own"},
	} {
		if got := Of("/h/lib", "/h", env).Find(OpenCode).(*Link).ConfigDir; got != want {
			t.Errorf("%v: %s, want %s", env, got, want)
		}
	}
	a := Of("/h/lib", "/h", nil)
	if a.Find("pi") != nil || a.Find("") != nil || a.Find(ClaudeCode) == nil {
		t.Fatal("found by another name")
	}
}
