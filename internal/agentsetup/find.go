// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"encoding/json"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

// program is what the places an agent may be in tell of it.
type program struct {
	found   bool
	old     bool
	version string // "" when it cannot be told
}

// programs is where the program called name may be: what PATH names, and where its installers and
// the usual Node version managers put it (own are the folders of the home that are this agent's
// alone), as an engine started by the service manager has a short PATH.
func programs(home, pathEnv, name string, own ...string) []string {
	dirs := filepath.SplitList(pathEnv)
	for _, d := range append([]string{".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin"}, own...) {
		dirs = append(dirs, filepath.Join(home, d))
	}
	dirs = append(dirs, "/usr/local/bin", "/opt/homebrew/bin")
	nvm, _ := filepath.Glob(filepath.Join(home, ".nvm/versions/node/*/bin"))
	var out []string
	for _, d := range append(dirs, nvm...) {
		if filepath.IsAbs(d) {
			out = append(out, filepath.Join(d, name))
		}
	}
	return out
}

var versionRE = regexp.MustCompile(`^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$`)

func isProgram(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}

// find looks, and runs nothing. With several, it is old only when every one is known to be older
// than min, as which of them the user's shell runs cannot be told. packages are the names npm has
// for the program.
func find(programs []string, min string, packages ...string) program {
	f := program{}
	unknown := false
	for _, p := range programs {
		if !isProgram(p) {
			continue
		}
		f.found = true
		v := versionAt(p, packages)
		switch {
		case v == "":
			unknown = true
		case f.version == "" || less(f.version, v):
			f.version = v
		}
	}
	if unknown {
		f.version = ""
	}
	f.old = f.version != "" && less(f.version, min)
	return f
}

// versionAt reads it from where the program is: a native installer names the file by its version,
// and npm's package says it beside the program.
func versionAt(program string, packages []string) string {
	real, err := filepath.EvalSymlinks(program)
	if err != nil {
		return ""
	}
	if versionRE.MatchString(filepath.Base(real)) {
		return filepath.Base(real)
	}
	dir := filepath.Dir(real)
	for range 3 {
		if f, err := os.Open(filepath.Join(dir, "package.json")); err == nil {
			b, _ := io.ReadAll(io.LimitReader(f, 1<<20))
			_ = f.Close()
			var pkg struct{ Name, Version string }
			if json.Unmarshal(b, &pkg) == nil && slices.Contains(packages, pkg.Name) && versionRE.MatchString(pkg.Version) {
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

// othersWrite is the folder, on the way to the program at p or to where its links lead, in which
// another user of the machine could put a program of their own; "" when there is none.
func othersWrite(p string) string {
	for range 40 {
		dir := filepath.Dir(p)
		real, err := filepath.EvalSymlinks(dir)
		if err != nil {
			return dir
		}
		for _, d := range []string{dir, real} {
			if at := sharedAbove(d); at != "" {
				return at
			}
		}
		p = filepath.Join(real, filepath.Base(p))
		to, err := os.Readlink(p)
		if err != nil {
			if fi, err := os.Stat(p); err != nil || shared(fi) {
				return real
			}
			return ""
		}
		if !filepath.IsAbs(to) {
			to = filepath.Join(real, to)
		}
		p = to
	}
	return filepath.Dir(p)
}

// sharedAbove is dir, or the folder above it, that others can write; "" for none. In a folder like
// /tmp they can add names but not take away another's, which only matters for dir itself.
func sharedAbove(dir string) string {
	for at := dir; ; at = filepath.Dir(at) {
		fi, err := os.Stat(at)
		if err != nil || shared(fi) && (at == dir || fi.Mode()&os.ModeSticky == 0 || !rootsOrMine(fi)) {
			return at
		}
		if at == filepath.Dir(at) {
			return ""
		}
	}
}

func shared(fi os.FileInfo) bool {
	perm := fi.Mode().Perm()
	return !rootsOrMine(fi) || perm&0o002 != 0 || perm&0o020 != 0 && !closedGroup(fi)
}

func rootsOrMine(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && (st.Uid == 0 || int(st.Uid) == os.Geteuid())
}

// closedGroup says whether nobody is in fi's group but this user and those who are root anyway:
// root's own, macOS's administrators, and the group many Linux systems make for each user.
func closedGroup(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	if st.Gid == 0 || runtime.GOOS == "darwin" && st.Gid == 80 {
		return true
	}
	g, err := user.LookupGroupId(strconv.Itoa(int(st.Gid)))
	if err != nil {
		return false
	}
	me, err := user.LookupId(strconv.Itoa(os.Geteuid()))
	return err == nil && g.Name == me.Username
}
