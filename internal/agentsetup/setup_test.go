// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"golang.org/x/sys/unix"
)

func pluginV(v string) fstest.MapFS {
	return fstest.MapFS{
		".claude-plugin/marketplace.json":   {Data: []byte(`{"name":"lem"}`)},
		"lem-agent/hooks/register.js":       {Data: []byte("// " + v)},
		"lem-agent/hooks/only-" + v + ".js": {Data: []byte("//")},
	}
}

const (
	claudeDir  = "agent/claude"
	recordFile = "agent/claude.json"
)

type box struct {
	t    *testing.T
	home string
	*Setup
}

func newBox(t *testing.T) *box {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b := &box{t: t, home: home, Setup: &Setup{Lib: filepath.Join(home, ".local/lib/lem"),
		ConfigDir: filepath.Join(home, ".claude"), Plugin: pluginV("1")}}
	for _, d := range []string{b.Lib, b.ConfigDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return b
}

func (b *box) file() string { return filepath.Join(b.ConfigDir, "settings.json") }

func (b *box) write(p, s string) {
	b.t.Helper()
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		b.t.Fatal(err)
	}
}

func (b *box) read(p string) string {
	b.t.Helper()
	s, err := os.ReadFile(p)
	if err != nil {
		b.t.Fatal(err)
	}
	return string(s)
}

func (b *box) do(a Action) *Plan {
	b.t.Helper()
	p, err := b.Plan(a)
	if err != nil {
		b.t.Fatalf("plan %s: %v", a, err)
	}
	if err := b.Apply(a, p.Digest); err != nil {
		b.t.Fatalf("%s: %v", a, err)
	}
	return p
}

func (b *box) state(want State, why string) {
	b.t.Helper()
	if st, err := b.Look(); err != nil || st.State != want || st.Why != why {
		b.t.Fatalf("state %+v, %v; want %s %s", st, err, want, why)
	}
}

func (b *box) refused(a Action, want Code) {
	b.t.Helper()
	before := b.snapshot()
	_, err := b.Plan(a)
	if err == nil || CodeOf(err) != want {
		b.t.Fatalf("plan %s: %v, want %s", a, err, want)
	}
	if err := b.Apply(a, strings.Repeat("0", 64)); err == nil || CodeOf(err) != want {
		b.t.Fatalf("%s: %v, want %s", a, err, want)
	}
	b.unchanged(before)
}

// snapshot is everything under the home: names, modes, links and bytes.
func (b *box) snapshot() map[string]string {
	b.t.Helper()
	m := map[string]string{}
	err := filepath.WalkDir(b.home, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		v := fi.Mode().String()
		switch {
		case fi.Mode()&fs.ModeSymlink != 0:
			to, _ := os.Readlink(p)
			v += to
		case fi.Mode().IsRegular():
			s, _ := os.ReadFile(p)
			v += string(s)
		}
		m[p] = v
		return nil
	})
	if err != nil {
		b.t.Fatal(err)
	}
	return m
}

func (b *box) unchanged(before map[string]string) {
	b.t.Helper()
	if after := b.snapshot(); !reflect.DeepEqual(before, after) {
		b.t.Fatalf("something was changed:\nbefore %q\nafter  %q", before, after)
	}
}

// However the user's file is written, installing adds the two entries and no other byte goes,
// and removing gives back the very same file.
func TestTheUsersTextSurvives(t *testing.T) {
	for name, in := range map[string]string{
		"two spaces":     "{\n  \"theme\": \"dark\",\n  \"env\": { \"TOKEN\": \"s\\u0065cret\" }\n}\n",
		"tabs":           "{\n\t\"b\":   1.50,\n\n\t\"a\": [1,\n 2]\n}",
		"one line":       `{"theme":"dark","n":12345678901234567890}`,
		"one line, one":  `{ "theme": "dark" }`,
		"crlf":           "{\r\n    \"theme\": \"dark\"\r\n}\r\n",
		"empty":          "{}",
		"own containers": "{\n  \"enabledPlugins\": {\n    \"x@y\": true\n  },\n  \"extraKnownMarketplaces\": {\n    \"y\": {\"source\": {\"source\": \"github\", \"repo\": \"a/b\"}}\n  },\n  \"z\": null\n}\n",
		"empty ones":     "{\n  \"enabledPlugins\": {},\n  \"extraKnownMarketplaces\": {},\n  \"unknown\": {\"deep\": [{\"}\": \"]\\\"\"}]}\n}\n",
		"odd strings":    `{"a\"}{":"\\","enabledPlugins":{"p\u0040q":false}}`,
		"comma first":    "{ \"a\": 1\n, \"b\": 2\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			b := newBox(t)
			b.write(b.file(), in)
			before, _ := values([]byte(in))
			b.do(Install)
			out := b.read(b.file())
			after, ok := values([]byte(out))
			if !ok {
				t.Fatalf("not JSON:\n%s", out)
			}
			if after[keyPlugins].(map[string]any)[plugin] != true {
				t.Fatalf("not switched on:\n%s", out)
			}
			src := after[keyMarkets].(map[string]any)[marketplace].(map[string]any)["source"]
			if !reflect.DeepEqual(src, map[string]any{"source": "directory", "path": b.Lib + "/agent/claude"}) {
				t.Fatalf("the marketplace is %v", src)
			}
			for k, v := range before {
				if k != keyPlugins && k != keyMarkets && !reflect.DeepEqual(after[k], v) {
					t.Fatalf("%s changed from %v to %v", k, v, after[k])
				}
			}
			// Every character that was there still is, in its order.
			i := 0
			for j := 0; j < len(out) && i < len(in); j++ {
				if out[j] == in[i] {
					i++
				}
			}
			if i != len(in) {
				t.Fatalf("text was lost:\n%s\n->\n%s", in, out)
			}
			b.state(Installed, "")
			b.do(Remove)
			if got := b.read(b.file()); got != in {
				t.Fatalf("removing left\n%q\nof\n%q", got, in)
			}
			b.state(NotInstalled, "")
			b.onlyRemoved()
		})
	}
}

// Added as a person would write it.
func TestItIsLaidOutAsTheFileIs(t *testing.T) {
	b := newBox(t)
	b.Lib = filepath.Join(b.home, "L")
	_ = os.Mkdir(b.Lib, 0o700)
	b.write(b.file(), "{\n\t\"theme\": \"dark\"\n}\n")
	b.do(Install)
	want := "{\n\t\"theme\": \"dark\",\n\t\"extraKnownMarketplaces\": {\n\t\t\"lem\": {\n\t\t\t\"source\": {\n\t\t\t\t\"source\": \"directory\",\n\t\t\t\t\"path\": \"" +
		b.Lib + "/agent/claude\"\n\t\t\t}\n\t\t}\n\t},\n\t\"enabledPlugins\": {\n\t\t\"lem-agent@lem\": true\n\t}\n}\n"
	if got := b.read(b.file()); got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
}

func TestSettingsThatCannotBeChangedSafelyAreLeft(t *testing.T) {
	for name, c := range map[string]struct {
		in   string
		want Code
	}{
		"comments":             {"{\n  // mine\n  \"a\": 1\n}", CodeSettingsInvalid},
		"trailing comma":       {`{"a":1,}`, CodeSettingsInvalid},
		"cut short":            {`{"a":`, CodeSettingsInvalid},
		"no text":              {"", CodeSettingsInvalid},
		"a list":               {"[]", CodeSettingsInvalid},
		"two documents":        {"{}{}", CodeSettingsInvalid},
		"not UTF-8":            {"{\"a\":\"\xff\"}", CodeSettingsInvalid},
		"a key twice":          {`{"enabledPlugins":{},"enabledPlugins":{"a@b":true}}`, CodeSettingsInvalid},
		"a key twice, escaped": {`{"enabledPlugins":{},"enabled\u0050lugins":{}}`, CodeSettingsInvalid},
		"not an object":        {`{"enabledPlugins":["a"]}`, CodeSettingsInvalid},
		"null":                 {`{"extraKnownMarketplaces":null}`, CodeSettingsInvalid},
		"another lem":          {`{"extraKnownMarketplaces":{"lem":{"source":{"source":"github","repo":"x/lem"}}}}`, CodeConflict},
		"ours and more":        {`{"extraKnownMarketplaces":{"lem":{"source":{"source":"directory","path":"LIB/agent/claude","ref":"x"}}}}`, CodeConflict},
		"another value":        {`{"enabledPlugins":{"lem-agent@lem":"1.0"}}`, CodeConflict},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBox(t)
			b.write(b.file(), strings.ReplaceAll(c.in, "LIB", b.Lib))
			b.refused(Install, c.want)
		})
	}
}

func TestFilesThatAreNotPlainlyTheUsersAreLeft(t *testing.T) {
	t.Run("a FIFO", func(t *testing.T) {
		b := newBox(t)
		if err := unix.Mkfifo(b.file(), 0o600); err != nil {
			t.Fatal(err)
		}
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("a folder", func(t *testing.T) {
		b := newBox(t)
		_ = os.Mkdir(b.file(), 0o700)
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("a link to nothing", func(t *testing.T) {
		b := newBox(t)
		_ = os.Symlink("gone.json", b.file())
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("a hard link", func(t *testing.T) {
		b := newBox(t)
		b.write(b.file(), "{}")
		if err := os.Link(b.file(), filepath.Join(b.home, "dotfiles.json")); err != nil {
			t.Fatal(err)
		}
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("another user's", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("non-root only")
		}
		b := newBox(t)
		_ = os.Symlink("/etc/passwd", b.file())
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("read-only", func(t *testing.T) {
		b := newBox(t)
		b.write(b.file(), "{}")
		_ = os.Chmod(b.file(), 0o444)
		b.refused(Install, CodeSettingsUnsafe)
	})
	t.Run("too large", func(t *testing.T) {
		b := newBox(t)
		b.write(b.file(), `{"a":"`+strings.Repeat("x", maxSettings)+`"}`)
		b.refused(Install, CodeSettingsUnsafe)
	})
}

// The link stays and the file it leads to is the one changed, its mode kept; nothing is left
// beside either.
func TestALinkedSettingsFile(t *testing.T) {
	b := newBox(t)
	dot := filepath.Join(b.home, "dotfiles")
	_ = os.Mkdir(dot, 0o700)
	b.write(filepath.Join(dot, "claude.json"), "{\"a\":1}\n")
	if err := os.Chmod(filepath.Join(dot, "claude.json"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../dotfiles/claude.json", b.file()); err != nil {
		t.Fatal(err)
	}
	p := b.do(Install)
	if p.Target != filepath.Join(dot, "claude.json") || p.Settings != b.file() {
		t.Fatalf("the plan names %s and %s", p.Settings, p.Target)
	}
	if to, err := os.Readlink(b.file()); err != nil || to != "../dotfiles/claude.json" {
		t.Fatalf("the link is %q, %v", to, err)
	}
	fi, err := os.Stat(filepath.Join(dot, "claude.json"))
	if err != nil || fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode %v, %v", fi.Mode(), err)
	}
	if !strings.Contains(b.read(filepath.Join(dot, "claude.json")), plugin) {
		t.Fatal("the file behind the link was not changed")
	}
	for _, d := range []string{dot, b.ConfigDir} {
		if ents, _ := os.ReadDir(d); len(ents) != 1 {
			t.Fatalf("%s holds %v", d, ents)
		}
	}
}

// The planted attack: a yes to one thing used for another. Nothing is written for any of them.
func TestAYesIsToExactlyWhatWasShown(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), `{"a":1}`)
	p, err := b.Plan(Install)
	if err != nil {
		t.Fatal(err)
	}
	try := func(what string, a Action, digest string) {
		t.Helper()
		before := b.snapshot()
		if err := b.Apply(a, digest); CodeOf(err) != CodeChanged {
			t.Fatalf("%s: %v", what, err)
		}
		b.unchanged(before)
	}
	try("no yes at all", Install, "")
	try("a made-up one", Install, strings.Repeat("a", 64))
	b.write(b.file(), `{"a":2}`)
	try("other settings", Install, p.Digest)
	b.write(b.file(), `{"a":1}`)
	if err := os.Chmod(b.file(), 0o600); err != nil {
		t.Fatal(err)
	}
	try("another mode", Install, p.Digest)
	_ = os.Chmod(b.file(), 0o644)
	b.Plugin = pluginV("2")
	try("another plugin", Install, p.Digest)
	b.Plugin = pluginV("1")
	other := filepath.Join(b.home, "other.json")
	b.write(other, `{"a":1}`)
	_ = os.Remove(b.file())
	_ = os.Symlink(other, b.file())
	try("another file behind the name", Install, p.Digest)
	_ = os.Remove(b.file())
	b.write(b.file(), `{"a":1}`)
	if err := b.Apply(Install, p.Digest); err != nil {
		t.Fatalf("the same thing as was shown: %v", err)
	}
	try("a yes to installing, for removing", Remove, p.Digest)
}

// Claude writes its settings at any time: a write between the reading and the replacing wins.
func TestAWriteMeanwhileIsNotLost(t *testing.T) {
	for _, a := range []Action{Install, Remove} {
		t.Run(string(a), func(t *testing.T) {
			b := newBox(t)
			b.write(b.file(), `{"a":1}`)
			if a == Remove {
				b.do(Install)
			}
			p, err := b.Plan(a)
			if err != nil {
				t.Fatal(err)
			}
			beforeReplace = func() { b.write(b.file(), `{"theirs":true}`) }
			defer func() { beforeReplace = nil }()
			if err := b.Apply(a, p.Digest); CodeOf(err) != CodeChanged {
				t.Fatalf("%v", err)
			}
			if got := b.read(b.file()); got != `{"theirs":true}` {
				t.Fatalf("their write was lost: %s", got)
			}
			if ents, _ := os.ReadDir(b.ConfigDir); len(ents) != 1 {
				t.Fatalf("left behind: %v", ents)
			}
			if _, err := os.Lstat(filepath.Join(b.Lib, "agent")); a == Install && !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("a refused install left its files: %v", err)
			}
		})
	}
}

// A link planted under the temporary name is not written through.
func TestThePlantedTemporaryFile(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), `{}`)
	victim := filepath.Join(b.home, "victim")
	b.write(victim, "keep")
	_ = os.Symlink(victim, filepath.Join(b.ConfigDir, ".settings.json.lem-tmp"))
	b.do(Install)
	if b.read(victim) != "keep" {
		t.Fatal("written through a planted link")
	}
}

// Folders of Lem's that lead elsewhere take nothing there with them.
func TestLemsFolderLeadingOutside(t *testing.T) {
	for _, at := range []string{"agent", "agent/claude", "agent/claude/lem-agent"} {
		b := newBox(t)
		b.write(b.file(), `{}`)
		out := filepath.Join(b.home, "outside")
		_ = os.MkdirAll(filepath.Join(out, "hooks"), 0o700)
		b.write(filepath.Join(out, "hooks", "mine.js"), "mine")
		_ = os.MkdirAll(filepath.Join(out, "claude"), 0o700)
		b.write(filepath.Join(out, "claude", "mine.js"), "mine")
		_ = os.MkdirAll(filepath.Dir(filepath.Join(b.Lib, at)), 0o700)
		if err := os.Symlink(out, filepath.Join(b.Lib, at)); err != nil {
			t.Fatal(err)
		}
		if p, err := b.Plan(Install); err == nil {
			_ = b.Apply(Install, p.Digest)
		}
		_, _ = b.RemoveNow()
		if ents, _ := os.ReadDir(filepath.Join(out, "hooks")); len(ents) != 1 || b.read(filepath.Join(out, "hooks", "mine.js")) != "mine" {
			t.Fatalf("%s: outside now holds %v", at, ents)
		}
		if ents, _ := os.ReadDir(filepath.Join(out, "claude")); len(ents) != 1 {
			t.Fatalf("%s: outside now holds %v", at, ents)
		}
		if ents, _ := os.ReadDir(out); len(ents) != 2 {
			t.Fatalf("%s: outside now holds %v", at, ents)
		}
	}
}

// No settings file and no folder of Claude's: both are made, private, and both go again.
func TestNoSettingsYet(t *testing.T) {
	b := newBox(t)
	_ = os.Remove(b.ConfigDir)
	b.state(NoClaude, "")
	b.refused(Install, CodeNoClaude)
	b.Programs = []string{b.claude("2.1.352")}
	b.state(NotInstalled, "")
	if p := b.do(Install); !p.Creates {
		t.Fatal("the plan does not say that it makes the file")
	}
	if fi, err := os.Stat(b.file()); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", fi, err)
	}
	if p := b.do(Remove); !p.Deletes {
		t.Fatal("the plan does not say that the file goes")
	}
	if _, err := os.Lstat(b.ConfigDir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Claude's folder is still there: %v", err)
	}
}

// The same where the home folder's own name goes through a link, and where Claude's folder is a
// link to nothing, which is the user's and stays.
func TestNoSettingsYetBehindALink(t *testing.T) {
	b := newBox(t)
	_ = os.Remove(b.ConfigDir)
	b.Programs = []string{b.claude("2.1.352")}
	link := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(b.home, link); err != nil {
		t.Fatal(err)
	}
	b.ConfigDir = filepath.Join(link, ".claude")
	b.do(Install)
	b.state(Installed, "")
	b.do(Remove)
	if err := os.Symlink("gone", b.ConfigDir); err != nil {
		t.Fatal(err)
	}
	before := b.snapshot()
	p, err := b.Plan(Install)
	if err == nil {
		err = b.Apply(Install, p.Digest)
	}
	if err == nil {
		t.Fatal("installed into a folder that is not there")
	}
	b.unchanged(before)
}

// What the user wrote into a file Lem made is theirs.
func TestAFileLemMadeAndTheUserUsed(t *testing.T) {
	b := newBox(t)
	b.do(Install)
	b.write(b.file(), strings.Replace(b.read(b.file()), "{", "{\n  \"theme\": \"dark\",", 1))
	if p := b.do(Remove); p.Deletes {
		t.Fatal("the user's file would go")
	}
	if got, _ := values([]byte(b.read(b.file()))); !reflect.DeepEqual(got, map[string]any{"theme": "dark"}) {
		t.Fatalf("left %v", got)
	}
}

// A marketplace called lem that is not Lem's is left, whether Lem was here before it or not.
func TestAnothersMarketplaceStays(t *testing.T) {
	theirs := `{"extraKnownMarketplaces":{"lem":{"source":{"source":"github","repo":"x/lem"}}}}`
	b := newBox(t)
	b.write(b.file(), theirs)
	b.refused(Remove, CodeNotInstalled)
	b.write(b.file(), "{}")
	b.do(Install)
	b.write(b.file(), theirs)
	if p := b.do(Remove); len(p.Changes) != 0 || b.read(b.file()) != theirs {
		t.Fatalf("%v left %s", p.Changes, b.read(b.file()))
	}
	b.onlyRemoved()
}

// onlyRemoved says that what is left in Lem's folder after a removal is the record that it was.
func (b *box) onlyRemoved() {
	b.t.Helper()
	d, err := os.ReadDir(filepath.Join(b.Lib, "agent"))
	if err != nil || len(d) != 1 || d[0].Name() != "claude.removed" {
		b.t.Fatalf("Lem's folder holds %v: %v", d, err)
	}
}

// Claude's own switch for updating a marketplace writes into the entry: it is still Lem's.
func TestClaudeWritesIntoTheEntry(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), `{"a":1}`)
	b.do(Install)
	touched := strings.Replace(b.read(b.file()), `"lem":{`, `"lem":{"autoUpdate":true,`, 1)
	if !strings.Contains(touched, "autoUpdate") {
		t.Fatalf("nothing was planted: %s", touched)
	}
	b.write(b.file(), touched)
	b.state(Installed, "")
	b.Plugin = pluginV("2")
	if done, err := b.Refresh(); err != nil || !done {
		t.Fatalf("refreshed %v, %v", done, err)
	}
	if b.do(Install); b.read(b.file()) != touched {
		t.Fatalf("installing again wrote %s", b.read(b.file()))
	}
	if p := b.do(Remove); !strings.Contains(string(p.Changes[1].Old), "autoUpdate") {
		t.Fatalf("the plan does not show all that goes: %s", p.Changes[1].Old)
	}
	if got := b.read(b.file()); got != `{"a":1}` {
		t.Fatalf("left %s", got)
	}
}

// A file whose group cannot be given to the new one is left: its mode would let another group read it.
func TestAGroupThatCannotBeKept(t *testing.T) {
	groups, _ := os.Getgroups()
	if os.Geteuid() == 0 || os.Getegid() == 0 || slices.Contains(groups, 0) {
		t.Skip("needs a group this user is not in")
	}
	b := newBox(t)
	b.write(b.file(), "{}")
	s, err := readSettings(b.file())
	if err != nil {
		t.Fatal(err)
	}
	s.gid = 0
	if err := s.write(filepath.Join(b.home, "new"), []byte("{}")); err == nil {
		t.Fatal("written with another group")
	}
}

// With only the alias there, a canonical key beside it would switch the user's own
// marketplaces off.
func TestTheMarketplacesOtherName(t *testing.T) {
	b := newBox(t)
	in := `{"additionalMarketplaces":{"y":{"source":{"source":"github","repo":"a/b"}}}}`
	b.write(b.file(), in)
	b.do(Install)
	m, _ := values([]byte(b.read(b.file())))
	if _, there := m[keyMarkets]; there || len(m[keyMarketsAlias].(map[string]any)) != 2 {
		t.Fatalf("%v", m)
	}
	b.state(Installed, "")
	b.do(Remove)
	if got := b.read(b.file()); got != in {
		t.Fatalf("%s", got)
	}
}

// The canonical key added by hand since: what Lem put under the other one goes all the same.
func TestTheOtherNameIsLeftBehind(t *testing.T) {
	b := newBox(t)
	in := `{"additionalMarketplaces":{"y":{"source":{"source":"github","repo":"a/b"}}}}`
	b.write(b.file(), in)
	b.do(Install)
	b.write(b.file(), strings.Replace(b.read(b.file()), "{", `{"extraKnownMarketplaces":{},`, 1))
	b.do(Remove)
	if got, want := b.read(b.file()), strings.Replace(in, "{", `{"extraKnownMarketplaces":{},`, 1); got != want {
		t.Fatalf("left %s", got)
	}
}

func TestWhatItSaysIsSo(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), "{}")
	b.state(NotInstalled, "")
	b.refused(Remove, CodeNotInstalled)
	b.do(Install)
	b.state(Installed, "")
	installed := b.read(b.file())

	b.write(b.file(), strings.Replace(installed, `"lem-agent@lem": true`, `"lem-agent@lem": false`, 1))
	b.state(Broken, WhyOff)
	b.write(b.file(), `{"enabledPlugins":{"lem-agent@lem":true}}`)
	b.state(Broken, WhySettings)
	b.write(b.file(), "{ // oops")
	b.state(Broken, WhySettings)
	b.write(b.file(), "{}") // taken out by hand, or by Claude's own command
	b.state(NotInstalled, "")
	b.write(b.file(), installed)

	js := filepath.Join(b.Lib, claudeDir, "lem-agent/hooks/register.js")
	b.write(js, "// edited")
	b.state(Broken, WhyFiles)
	b.do(Install)
	b.state(Installed, "")
	_ = os.Remove(js)
	b.state(Broken, WhyFiles)
	b.do(Install)

	_ = os.Remove(filepath.Join(b.Lib, recordFile))
	b.state(Broken, WhyRecord)
	if p := b.do(Install); len(p.Changes) != 0 {
		t.Fatalf("settings that already say it would be changed: %v", p.Changes)
	}
	if b.read(b.file()) != installed {
		t.Fatal("the settings were written for nothing")
	}
	b.Plugin = pluginV("2")
	b.state(Outdated, "")
}

// A newer engine replaces the files it was agreed to, whole, and nothing where it was not, was
// taken out or was switched off.
func TestRefreshNeverInstalls(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), "{}")
	refresh := func(want bool) {
		t.Helper()
		before := b.snapshot()
		done, err := b.Refresh()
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
	settings := b.read(b.file())
	b.Plugin = pluginV("2")
	refresh(true)
	b.state(Installed, "")
	if b.read(b.file()) != settings {
		t.Fatal("the settings were written")
	}
	if _, err := os.Stat(filepath.Join(b.Lib, claudeDir, "lem-agent/hooks/only-1.js")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the old version's file is still there: %v", err)
	}
	b.Plugin = pluginV("3")
	for _, s := range []string{
		"{}",
		"{ broken",
		strings.Replace(settings, `"lem-agent@lem": true`, `"lem-agent@lem": false`, 1),
	} {
		b.write(b.file(), s)
		refresh(false)
	}
	// The plugin's folder deleted: that is the user's to undo.
	b.write(b.file(), settings)
	_ = os.RemoveAll(filepath.Join(b.Lib, claudeDir))
	refresh(false)
	b.state(Broken, WhyFiles)
	b.Plugin = pluginV("1")
	b.do(Install)
	b.Plugin = pluginV("3")
	// Settings that name it, and no record of a yes.
	b.write(filepath.Join(b.Lib, recordFile), "{}")
	refresh(false)
	_ = os.Remove(filepath.Join(b.Lib, recordFile))
	refresh(false)
}

// The plan is all that is shown: it must say every change and none of the rest of the file.
func TestThePlanHoldsNoOtherSetting(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), `{"env":{"ANTHROPIC_API_KEY":"sk-secret"},"enabledPlugins":{"private@corp":true,"lem-agent@lem":false}}`)
	p, err := b.Plan(Install)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := json.Marshal(p)
	for _, s := range []string{"secret", "ANTHROPIC", "private@corp"} {
		if strings.Contains(string(doc), s) {
			t.Fatalf("the plan tells %q: %s", s, doc)
		}
	}
	if len(p.Changes) != 2 || string(p.Changes[1].Old) != "false" || string(p.Changes[1].New) != "true" || len(p.Files) != 3 {
		t.Fatalf("%s", doc)
	}
}

// The net under the editing: a text that says anything but the old one and the changes shown is
// refused.
func TestATextThatSaysSomethingElse(t *testing.T) {
	before := []byte(`{"a":1,"enabledPlugins":{"x@y":true}}`)
	p := Plan{Changes: []Change{{Path: []string{keyPlugins, plugin}, New: json.RawMessage("true")}}}
	for after, good := range map[string]bool{
		`{"a":1,"enabledPlugins":{"x@y":true,"lem-agent@lem":true}}`:       true,
		`{"a":2,"enabledPlugins":{"x@y":true,"lem-agent@lem":true}}`:       false,
		`{"enabledPlugins":{"x@y":true,"lem-agent@lem":true}}`:             false,
		`{"a":1,"enabledPlugins":{"lem-agent@lem":true}}`:                  false,
		`{"a":1,"b":0,"enabledPlugins":{"x@y":true,"lem-agent@lem":true}}`: false,
		`{"a":1,"enabledPlugins":{"x@y":true,"lem-agent@lem":false}}`:      false,
		`{"a":1,"enabledPlugins":{"x@y":true}}`:                            false,
		`{"a":1,"enabledPlugins":{"x@y":true,"lem-agent@lem":true}`:        false,
	} {
		p.after = []byte(after)
		if err := p.check(before); (err == nil) != good {
			t.Errorf("%s: %v", after, err)
		}
	}
}

// Two at once: the second is told so and changes nothing.
func TestOneAtATime(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), "{}")
	p, err := b.Plan(Install)
	if err != nil {
		t.Fatal(err)
	}
	err = b.store().locked(func(*os.Root) error {
		if err := b.Apply(Install, p.Digest); CodeOf(err) != CodeBusy {
			t.Fatalf("%v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// claude puts a program where the native installer does and gives its path.
func (b *box) claude(version string) string {
	b.t.Helper()
	dir := filepath.Join(b.home, "versions-"+version)
	_ = os.MkdirAll(dir, 0o700)
	b.write(filepath.Join(dir, version), "#!/bin/sh\ntouch "+b.home+"/ran\n")
	_ = os.Chmod(filepath.Join(dir, version), 0o755)
	p := filepath.Join(dir, "claude")
	_ = os.Symlink(version, p)
	return p
}

func TestClaudesVersion(t *testing.T) {
	b := newBox(t)
	b.write(b.file(), "{}")
	old, recent := b.claude("2.1.335"), b.claude("2.1.1000")
	pkg := filepath.Join(b.home, "lib/node_modules/@anthropic-ai/claude-code")
	_ = os.MkdirAll(filepath.Join(pkg, "bin"), 0o700)
	b.write(filepath.Join(pkg, "package.json"), `{"name":"@anthropic-ai/claude-code","version":"2.1.336"}`)
	npm := filepath.Join(pkg, "bin/claude.exe")
	b.write(npm, "")
	_ = os.Chmod(npm, 0o755)
	script := filepath.Join(b.home, "claude")
	b.write(script, "#!/bin/sh\n")
	_ = os.Chmod(script, 0o755)
	for _, c := range []struct {
		programs []string
		want     program
	}{
		{nil, program{}},
		{[]string{old}, program{found: true, old: true, version: "2.1.335"}},
		{[]string{npm}, program{found: true, version: "2.1.336"}},
		{[]string{old, recent}, program{found: true, version: "2.1.1000"}},
		{[]string{old, script}, program{found: true}},
	} {
		if got := find(c.programs, minClaude, nil, "@anthropic-ai/claude-code"); got != c.want {
			t.Errorf("%v: %+v, want %+v", c.programs, got, c.want)
		}
	}
	b.Programs = []string{old}
	b.refused(Install, CodeOldClaude)
	if _, err := os.Stat(filepath.Join(b.home, "ran")); err == nil {
		t.Fatal("claude was run")
	}
}

func (b *box) addNow(want bool) {
	b.t.Helper()
	p, err := b.AddNow()
	if err != nil || (p != nil) != want {
		b.t.Fatalf("AddNow: %v %v, want a plan %v", p, err, want)
	}
}

// Installing Lem is the yes, where Claude Code is and the user has not said otherwise: by the
// same plan, recorded the same way, so that a removal undoes exactly it.
func TestAddNow(t *testing.T) {
	b := newBox(t)
	if err := os.Remove(b.ConfigDir); err != nil {
		t.Fatal(err)
	}
	program := b.claude("2.1.1000")
	before := b.snapshot()
	b.addNow(false)
	b.unchanged(before)

	// The program alone is Claude Code: its folder and settings are made, and go again.
	b.Programs = []string{program}
	b.addNow(true)
	b.state(Installed, "")
	if _, err := b.RemoveNow(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(b.ConfigDir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Claude's folder stays: %v", err)
	}
	b.unchanged(before)

	// A removal the user asked for is remembered; adding it again forgets that.
	if err := os.Mkdir(b.ConfigDir, 0o700); err != nil {
		t.Fatal(err)
	}
	b.write(b.file(), "{}\n")
	b.addNow(true)
	b.addNow(false) // there already
	b.do(Remove)
	before = b.snapshot()
	b.addNow(false)
	b.unchanged(before)
	if b.Place() != "" {
		t.Fatal("a removal's record is taken for the plugin")
	}
	b.do(Install)
	if _, err := os.Lstat(filepath.Join(b.Lib, "agent/claude.removed")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a new yes keeps the removal: %v", err)
	}
	b.do(Remove)
	b.onlyRemoved()
	if err := b.RemoveFiles(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(b.Lib, "agent")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lem's folder keeps %v", err)
	}
}

// What the user has in Claude's settings for the plugin is theirs: AddNow leaves it, and says why
// only where it could not add the plugin it was asked for.
func TestAddNowLeavesTheUsersChoice(t *testing.T) {
	for _, c := range []struct {
		name, settings string
		code           Code
	}{
		{"switched off", `{"enabledPlugins": {"lem-agent@lem": false}}`, ""},
		{"their own", `{"enabledPlugins": {"lem-agent@lem": true}}`, ""},
		{"another lem", `{"extraKnownMarketplaces": {"lem": {"source": {"source": "github", "repo": "x/y"}}}}`, CodeConflict},
		{"not JSON", `{ // mine` + "\n}", CodeSettingsInvalid},
	} {
		b := newBox(t)
		b.Programs = []string{b.claude("2.1.1000")}
		b.write(b.file(), c.settings)
		before := b.snapshot()
		p, err := b.AddNow()
		if p != nil || CodeOf(err) != c.code && (err != nil || c.code != "") {
			t.Errorf("%s: %v %v, want %q", c.name, p, err, c.code)
		}
		b.unchanged(before)
	}
	// Agreed to once and switched off since, in Claude: not switched on again.
	b := newBox(t)
	b.Programs = []string{b.claude("2.1.1000")}
	b.write(b.file(), "{}")
	b.addNow(true)
	b.write(b.file(), strings.Replace(b.read(b.file()), "true", "false", 1))
	before := b.snapshot()
	b.addNow(false)
	b.unchanged(before)
	// Agreed to once, and the entries deleted from the settings by hand since: not written again.
	for _, theirs := range []string{"{}", `{"theme": "dark"}`} {
		b.write(b.file(), theirs)
		before = b.snapshot()
		b.addNow(false)
		b.unchanged(before)
	}
	// Too old a Claude Code: said, and nothing written.
	b = newBox(t)
	b.write(b.file(), "{}")
	b.Programs = []string{b.claude("2.1.335")}
	before = b.snapshot()
	if p, err := b.AddNow(); p != nil || CodeOf(err) != CodeOldClaude {
		t.Fatalf("%v %v", p, err)
	}
	b.unchanged(before)
	// A version that cannot be told, as a Homebrew cask's, or Claude's folder with no program
	// found: not added unasked.
	script := filepath.Join(b.home, "cask/claude")
	_ = os.MkdirAll(filepath.Dir(script), 0o700)
	b.write(script, "#!/bin/sh\n")
	_ = os.Chmod(script, 0o755)
	for _, programs := range [][]string{{script}, nil} {
		b.Programs = programs
		before = b.snapshot()
		if p, err := b.AddNow(); p != nil || CodeOf(err) != CodeOldClaude || !strings.Contains(err.Error(), "cannot be told") {
			t.Fatalf("%v: %v %v", programs, p, err)
		}
		b.unchanged(before)
	}
}
