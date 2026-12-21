// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// The first Claude Code that loads a plugin of this kind.
const minClaude = "2.1.336"

type claude struct {
	found   bool
	old     bool
	version string
}

// Programs is where claude may be: what PATH names, and where its installers and the usual
// Node version managers put it, as an engine started by the service manager has a short PATH.
func Programs(home, pathEnv string) []string {
	dirs := filepath.SplitList(pathEnv)
	for _, d := range []string{".local/bin", ".claude/local", ".claude/local/node_modules/.bin", ".npm-global/bin", ".bun/bin", ".volta/bin"} {
		dirs = append(dirs, filepath.Join(home, d))
	}
	dirs = append(dirs, "/usr/local/bin", "/opt/homebrew/bin")
	nvm, _ := filepath.Glob(filepath.Join(home, ".nvm/versions/node/*/bin"))
	var out []string
	for _, d := range append(dirs, nvm...) {
		if filepath.IsAbs(d) {
			out = append(out, filepath.Join(d, "claude"))
		}
	}
	return out
}

var versionRE = regexp.MustCompile(`^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$`)

// findClaude looks, and runs nothing. With several, it is old only when every one is known to
// be, as which of them the user's shell runs cannot be told.
func findClaude(programs []string) claude {
	c := claude{}
	unknown := false
	for _, p := range programs {
		fi, err := os.Stat(p)
		if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
			continue
		}
		c.found = true
		v := versionAt(p)
		switch {
		case v == "":
			unknown = true
		case c.version == "" || less(c.version, v):
			c.version = v
		}
	}
	if unknown {
		c.version = ""
	}
	c.old = c.version != "" && less(c.version, minClaude)
	return c
}

// versionAt reads it from where the program is: the native installer names the file by its
// version, and npm's package says it beside the program.
func versionAt(program string) string {
	real, err := filepath.EvalSymlinks(program)
	if err != nil {
		return ""
	}
	return versionOf(real)
}

// versionOf is versionAt of a program's own path, no link.
func versionOf(real string) string {
	if versionRE.MatchString(filepath.Base(real)) {
		return filepath.Base(real)
	}
	dir := filepath.Dir(real)
	for range 3 {
		if f, err := os.Open(filepath.Join(dir, "package.json")); err == nil {
			b, _ := io.ReadAll(io.LimitReader(f, 1<<20))
			_ = f.Close()
			var pkg struct{ Name, Version string }
			if json.Unmarshal(b, &pkg) == nil && pkg.Name == "@anthropic-ai/claude-code" && versionRE.MatchString(pkg.Version) {
				return pkg.Version
			}
			return ""
		}
		dir = filepath.Dir(dir)
	}
	return ""
}

func less(a, b string) bool {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := range x {
		m, _ := strconv.Atoi(x[i])
		n, _ := strconv.Atoi(y[i])
		if m != n {
			return m < n
		}
	}
	return false
}
