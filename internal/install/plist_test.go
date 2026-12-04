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
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The real templates, as the darwin tarball carries them.
const templateDir = "../engine/resources/internal/tmux/units"

func readTemplate(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(templateDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// A home with "&" in it: the rendering escapes it.
var goldenValues = plistValues{
	LemBin:    "/Users/u & co/.local/lib/lem/0.2.0/lem",
	TmuxBin:   "/opt/homebrew/bin/tmux",
	TmuxSock:  "/Users/u & co/.local/lib/lem/run/tmux.sock",
	TmuxConf:  "/Users/u & co/.config/lem/tmux.conf",
	EngineLog: "/Users/u & co/.local/state/lem/engine.log",
}

// ADR-0008 §6.2, R-13's darwin case: the real templates render to the
// golden files (testdata/plist), byte for byte, and what they render
// decodes with the engine's three variables and the versioned binary.
func TestPlistGolden(t *testing.T) {
	for _, n := range []string{plistEngine, plistTmux} {
		got, err := renderPlist(n, readTemplate(t, n), goldenValues)
		if err != nil {
			t.Fatalf("%s: %v", n, err)
		}
		want, err := os.ReadFile(filepath.Join("testdata", "plist", n+".golden"))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != string(want) {
			t.Errorf("%s rendered\n%s\nwant (testdata/plist/%s.golden)\n%s", n, got, n, want)
		}
		p, err := parsePlist(got)
		if err != nil {
			t.Fatalf("%s: %v", n, err)
		}
		if p.strings["Label"] != strings.TrimSuffix(n, ".plist") {
			t.Errorf("%s: Label %q", n, p.strings["Label"])
		}
	}
	p, _ := parsePlist(must(renderPlist(plistEngine, readTemplate(t, plistEngine), goldenValues)))
	if args := p.arrays["ProgramArguments"]; len(args) != 3 || args[0] != goldenValues.LemBin || args[1] != "engine" || args[2] != "run" {
		t.Fatalf("engine ProgramArguments %q", args)
	}
	tm, _ := parsePlist(must(renderPlist(plistTmux, readTemplate(t, plistTmux), goldenValues)))
	if args := tm.arrays["ProgramArguments"]; strings.Join(args, " ") != "/opt/homebrew/bin/tmux -D -S "+goldenValues.TmuxSock+" -f "+goldenValues.TmuxConf {
		t.Fatalf("tmux ProgramArguments %q", args)
	}
	// The engine reads LEM_TMUX_BIN, LEM_TMUX_SOCK and LEM_LOG_FILE and nothing
	// else of launchd's (the runtime half, ADR-0008 §15): all three present.
	a := string(readTemplate(t, plistEngine))
	for _, k := range []string{"<key>LEM_TMUX_BIN</key><string>@TMUX_BIN@</string>", "<key>LEM_TMUX_SOCK</key><string>@TMUX_SOCK@</string>",
		"<key>LEM_LOG_FILE</key><string>@ENGINE_LOG@</string>", "<string>@LEM_BIN@</string><string>engine</string><string>run</string>"} {
		if !strings.Contains(a, k) {
			t.Errorf("the engine template lacks %s", k)
		}
	}
	// tmux.conf takes no placeholder, on macOS as on Linux.
	if _, err := renderPlist(tmuxConf, readTemplate(t, tmuxConf), goldenValues); err != nil {
		t.Fatalf("tmux.conf: %v", err)
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

// The frozen placeholder rule: each refusal is seen.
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
	// < and > are escaped too: a value cannot close the element.
	v := goldenValues
	v.LemBin = "/x</string><string>/bin/sh"
	out, err := renderPlist(plistEngine, []byte(good), v)
	if err != nil || strings.Count(string(out), "<string>") != 1 || !strings.Contains(string(out), "&lt;/string&gt;") {
		t.Fatalf("%q %v", out, err)
	}
}

// The Go half of the verify: what plutil -lint would pass but Lem must not.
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
	// argc 4, the exec path, padding NULs, then argv (ADR-0008 §6.1, S1).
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

// getfsstat's mounts become mountinfo lines the one parser reads, spaces
// and all; the darwin network types are refused, APFS is not.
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
