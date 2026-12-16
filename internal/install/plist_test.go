// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release/releasetest"
)

const templateDir = "../units"

func readTemplate(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(templateDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// "&" in the home: the rendering must escape it.
var goldenValues = plistValues{
	LemBin:    "/Users/u & co/.local/lib/lem/0.2.0/lem",
	TmuxBin:   "/opt/homebrew/bin/tmux",
	TmuxSock:  "/Users/u & co/.local/lib/lem/run/tmux.sock",
	TmuxConf:  "/Users/u & co/.config/lem/tmux.conf",
	EngineLog: "/Users/u & co/.local/state/lem/engine.log",
}

// What this installer renders a release's plist with: no tmux.
var engineValues = plistValues{LemBin: goldenValues.LemBin, EngineLog: goldenValues.EngineLog}

func TestPlistGolden(t *testing.T) {
	got, err := renderPlist(plistEngine, readTemplate(t, plistEngine), engineValues)
	if err != nil {
		t.Fatal(err)
	}
	want, err := os.ReadFile(filepath.Join("testdata", "plist", plistEngine+".golden"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Errorf("rendered\n%s\nwant (testdata/plist/%s.golden)\n%s", got, plistEngine, want)
	}
	p, err := parsePlist(got)
	if err != nil {
		t.Fatal(err)
	}
	if p.strings["Label"] != strings.TrimSuffix(plistEngine, ".plist") {
		t.Errorf("Label %q", p.strings["Label"])
	}
	if args := p.arrays["ProgramArguments"]; len(args) != 3 || args[0] != goldenValues.LemBin || args[1] != "engine" || args[2] != "run" {
		t.Fatalf("engine ProgramArguments %q", args)
	}
	// The engine reads this and nothing else of launchd's; tmux is gone from it.
	a := string(readTemplate(t, plistEngine))
	for _, k := range []string{"<key>LEM_LOG_FILE</key><string>@ENGINE_LOG@</string>", "<string>@LEM_BIN@</string><string>engine</string><string>run</string>"} {
		if !strings.Contains(a, k) {
			t.Errorf("the engine template lacks %s", k)
		}
	}
	if strings.Contains(a, "TMUX") {
		t.Errorf("the engine template names tmux:\n%s", a)
	}
	if _, err := os.Stat(filepath.Join(templateDir, plistTmux)); err == nil {
		t.Errorf("the tree still has %s", plistTmux)
	}
}

// A release from before lem-release v3 is still rendered for a rollback to it, with a tmux; without
// one, its tmux placeholders are refused, as any unknown one is.
func TestPlistOfAVersionBeforeV3(t *testing.T) {
	old := releasetest.DarwinTmuxTemplates()
	tm, err := renderPlist(plistTmux, []byte(old.Tmux), goldenValues)
	if err != nil {
		t.Fatal(err)
	}
	p, err := parsePlist(tm)
	if err != nil {
		t.Fatal(err)
	}
	if args := p.arrays["ProgramArguments"]; strings.Join(args, " ") != "/opt/homebrew/bin/tmux -D -S "+goldenValues.TmuxSock+" -f "+goldenValues.TmuxConf {
		t.Fatalf("tmux ProgramArguments %q", args)
	}
	if _, err := renderPlist(plistEngine, []byte(old.Engine), goldenValues); err != nil {
		t.Fatalf("the old engine plist with a tmux: %v", err)
	}
	for _, n := range []string{plistEngine, plistTmux} {
		tmpl := old.Engine
		if n == plistTmux {
			tmpl = old.Tmux
		}
		if _, err := renderPlist(n, []byte(tmpl), engineValues); !errors.Is(err, ErrTemplate) {
			t.Errorf("%s with no tmux given: %v", n, err)
		}
	}
	if _, err := renderPlist(tmuxConf, []byte(old.Conf), goldenValues); err != nil {
		t.Fatalf("tmux.conf: %v", err)
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

func TestPlistRenderRefuses(t *testing.T) {
	good := "<dict><key>A</key><string>@LEM_BIN@</string></dict>"
	if out, err := renderPlist(plistEngine, []byte(good), goldenValues); err != nil || string(out) != "<dict><key>A</key><string>/Users/u &amp; co/.local/lib/lem/0.2.0/lem</string></dict>" {
		t.Fatalf("%q %v", out, err)
	}
	for name, tmpl := range map[string]string{
		"an unknown token":            "<string>@LEM_HOME@</string>",
		"part of a string":            "<string>@LEM_BIN@.old</string>",
		"after text in a string":      "<string>x@LEM_BIN@</string>",
		"in a key":                    "<key>@LEM_BIN@</key>",
		"in a comment":                "<!-- @LEM_BIN@ -->",
		"in an attribute":             `<plist version="@LEM_BIN@">`,
		"bare":                        "@TMUX_BIN@",
		"in a string with attributes": `<string a="b">@LEM_BIN@</string>`,
		"a carriage return":           "<string>@LEM_BIN@</string>\r\n",
		"a NUL":                       "<string>x</string>\x00",
	} {
		if _, err := renderPlist(plistEngine, []byte(tmpl), goldenValues); !errors.Is(err, ErrTemplate) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := renderPlist(tmuxConf, []byte("set -g default-command <string>@TMUX_BIN@</string>\n"), goldenValues); !errors.Is(err, ErrTemplate) {
		t.Errorf("a placeholder in tmux.conf: %v", err)
	}
	for name, v := range map[string]plistValues{
		"a relative path":     {LemBin: "lem", TmuxBin: "/t", TmuxSock: "/s", TmuxConf: "/c", EngineLog: "/l"},
		"a newline":           {LemBin: "/a\nb", TmuxBin: "/t", TmuxSock: "/s", TmuxConf: "/c", EngineLog: "/l"},
		"a control character": {LemBin: "/a", TmuxBin: "/t\x1b[0m", TmuxSock: "/s", TmuxConf: "/c", EngineLog: "/l"},
		"a placeholder":       {LemBin: "/a", TmuxBin: "/t", TmuxSock: "/@TMUX_CONF@", TmuxConf: "/c", EngineLog: "/l"},
		"an empty value":      {LemBin: "/a", TmuxBin: "/t", TmuxSock: "/s", TmuxConf: "/c"},
	} {
		if _, err := renderPlist(plistEngine, []byte(good), v); !errors.Is(err, ErrTemplate) {
			t.Errorf("%s: %v", name, err)
		}
	}
	v := goldenValues
	v.LemBin = "/x</string><string>/bin/sh"
	out, err := renderPlist(plistEngine, []byte(good), v)
	if err != nil || strings.Count(string(out), "<string>") != 1 || !strings.Contains(string(out), "&lt;/string&gt;") {
		t.Fatalf("%q %v", out, err)
	}
}

// What plutil -lint would pass but Lem must not.
func TestCheckPlist(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "lem")
	if err := os.WriteFile(exe, []byte("#!/bin/false\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	notExe := filepath.Join(dir, "data")
	if err := os.WriteFile(notExe, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	doc := func(body string) []byte {
		return []byte(`<?xml version="1.0" encoding="UTF-8"?>` + "\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n" +
			"<plist version=\"1.0\">\n<dict>\n" + body + "\n</dict>\n</plist>\n")
	}
	ok := "<key>Label</key><string>gg.lem.engine</string><key>ProgramArguments</key><array><string>" + exe + "</string><string>engine</string></array>" +
		"<key>EnvironmentVariables</key><dict><key>A</key><string>b</string></dict><key>RunAtLoad</key><true/><key>ThrottleInterval</key><integer>30</integer>" +
		"<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>"
	if err := checkPlist(plistEngine, doc(ok)); err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string][]byte{
		"another label":             doc(strings.Replace(ok, "gg.lem.engine<", "gg.lem.tmux<", 1)),
		"no label":                  doc(strings.Replace(ok, "<key>Label</key><string>gg.lem.engine</string>", "", 1)),
		"a key twice":               doc(ok + "<key>Label</key><string>gg.lem.engine</string>"),
		"no ProgramArguments":       doc("<key>Label</key><string>gg.lem.engine</string>"),
		"a relative executable":     doc(strings.Replace(ok, exe, "lem", 1)),
		"a missing executable":      doc(strings.Replace(ok, exe, filepath.Join(dir, "nope"), 1)),
		"a non-executable":          doc(strings.Replace(ok, exe, notExe, 1)),
		"a placeholder left":        doc(strings.Replace(ok, "<string>engine</string>", "<string>@ENGINE_LOG@</string>", 1)),
		"not XML":                   []byte("Label = gg.lem.engine;"),
		"two dicts":                 append(doc(ok)[:len(doc(ok))-len("</plist>\n")], []byte("<dict></dict></plist>\n")...),
		"text in the dict":          doc(ok + "stray"),
		"a non-string in the array": doc(strings.Replace(ok, "<string>engine</string>", "<integer>1</integer>", 1)),
		"an unknown element":        doc(ok + "<key>X</key><data>AA==</data>"),
		"markup in a string":        doc(strings.Replace(ok, "<string>engine</string>", "<string>a<b/>c</string>", 1)),
		"unclosed":                  doc(ok)[:len(doc(ok))-10],
	} {
		if err := checkPlist(plistEngine, b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestProcargs2(t *testing.T) {
	// argc 4, the exec path, padding NULs, then argv.
	b := append([]byte{4, 0, 0, 0}, []byte("/Users/runner/.local/lib/lem/0.2.0/lem\x00\x00\x00\x00/Users/runner/.local/lib/lem/0.2.0/lem\x00engine\x00run\x00")...)
	if p, err := parseProcargs2(b); err != nil || p != "/Users/runner/.local/lib/lem/0.2.0/lem" {
		t.Fatalf("%q %v", p, err)
	}
	for name, b := range map[string][]byte{
		"empty":         nil,
		"argc only":     {1, 0, 0, 0},
		"argc 0":        append([]byte{0, 0, 0, 0}, "/x\x00"...),
		"no NUL":        append([]byte{1, 0, 0, 0}, "/x"...),
		"relative path": append([]byte{1, 0, 0, 0}, "lem\x00"...),
		"empty path":    append([]byte{1, 0, 0, 0}, "\x00/x\x00"...),
	} {
		if _, err := parseProcargs2(b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestDarwinMounts(t *testing.T) {
	mi := mountinfoLines([]mount{
		{"/", "apfs"}, {"/System/Volumes/Data", "apfs"}, {"/Volumes/My Share", "smbfs"}, {"/Users/u/net", "nfs"},
		{"/Users/u/odd\\dir", "macfuse"}, {"/dev", "devfs"}, {"/x", "bad type"},
	})
	m := parseMountinfo(mi)
	for p, want := range map[string]string{
		"/Users/u": "apfs", "/Volumes/My Share/x": "smbfs", "/Users/u/net/y": "nfs", "/Users/u/odd\\dir": "macfuse", "/dev/null": "devfs", "/x": "unknown",
	} {
		if got := fsTypeOf(m, p); got != want {
			t.Errorf("%s: %q, want %q", p, got, want)
		}
	}
	for fs, network := range map[string]bool{"nfs": true, "smbfs": true, "afpfs": true, "webdav": true, "macfuse": true, "osxfuse": true,
		"apfs": false, "hfs": false, "devfs": false, "autofs": false, "msdos": false, "exfat": false} {
		if darwinNetworkFS.MatchString(fs) != network {
			t.Errorf("%s: network %v", fs, !network)
		}
	}
	if cString([]byte("apfs\x00\x00junk")) != "apfs" || cString([]byte("full")) != "full" {
		t.Fatal("cString")
	}
}
