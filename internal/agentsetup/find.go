// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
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

var (
	versionRE = regexp.MustCompile(`^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$`)
	// The number after "_" is of Homebrew's own changes.
	cellarRE = regexp.MustCompile(`/Cellar/[^/]+/(\d{1,6}\.\d{1,6}\.\d{1,6})(?:_\d+)?/bin/[^/]+$`)
)

func isProgram(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0
}

// find looks, and runs nothing. With several, it is old only when every one is known to be older
// than min, as which of them the user's shell runs cannot be told. packages are the names npm has
// for the program, and inside tells the version from the program itself, nil where that cannot be.
func find(programs []string, min string, inside func(path string) string, packages ...string) program {
	f := program{}
	unknown := false
	for _, p := range programs {
		if !isProgram(p) {
			continue
		}
		f.found = true
		v := versionAt(p, inside, packages)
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
// Homebrew a folder above it, and npm's package says it beside the program. The program's own bytes
// come last, as all of them may have to be read.
func versionAt(program string, inside func(path string) string, packages []string) string {
	real, err := filepath.EvalSymlinks(program)
	if err != nil {
		return ""
	}
	if versionRE.MatchString(filepath.Base(real)) {
		return filepath.Base(real)
	}
	if m := cellarRE.FindStringSubmatch(real); m != nil {
		return m[1]
	}
	if v := packageVersion(filepath.Dir(real), packages); v != "" || inside == nil {
		return v
	}
	return inside(real)
}

func packageVersion(dir string, packages []string) string {
	for range 3 {
		b, err := readRegular(filepath.Join(dir, "package.json"), 1<<20)
		if errors.Is(err, fs.ErrNotExist) {
			dir = filepath.Dir(dir)
			continue
		}
		var pkg struct{ Name, Version string }
		if err == nil && json.Unmarshal(b, &pkg) == nil && slices.Contains(packages, pkg.Name) && versionRE.MatchString(pkg.Version) {
			return pkg.Version
		}
		return ""
	}
	return ""
}

var (
	openCodeChannel = []byte(`="latest"`)
	openCodeBuilt   = regexp.MustCompile(`="(\d{1,6}\.\d{1,6}\.\d{1,6})",[\w$]{1,8}$`)
)

// openCodeInside finds what OpenCode's build writes into the program: its version and then its
// channel, two constants side by side whose names the build shortens.
func openCodeInside(r io.Reader) (string, error) {
	const before = 64
	buf := make([]byte, 1<<20)
	kept := 0
	for {
		n, err := io.ReadFull(r, buf[kept:])
		have := buf[:kept+n]
		for at := 0; ; {
			i := bytes.Index(have[at:], openCodeChannel)
			if i < 0 {
				break
			}
			at += i
			if m := openCodeBuilt.FindSubmatch(have[max(0, at-before):at]); m != nil {
				return string(m[1]), nil
			}
			at += len(openCodeChannel)
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		kept = copy(buf, have[len(have)-before-len(openCodeChannel):])
	}
}

// openRegular waits for nobody: whoever can write there could have left a pipe.
func openRegular(path string, most int64) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() || fi.Size() > most {
		_ = f.Close()
		return nil, fail(CodeUnsafe, path+" is not a file to read", err)
	}
	return f, nil
}

func readRegular(path string, most int64) ([]byte, error) {
	f, err := openRegular(path, most)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, most))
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

// othersWrite is the folder in which another user of the machine could put a program of their own
// in the place of the one at p; "" when there is none. It goes the way the system does, name by
// name and link by link, as each folder a name is looked up in has a say in where p leads.
func othersWrite(p string) string {
	at, rest, links := "/", strings.Split(p, "/"), 0
	for len(rest) > 0 {
		name := rest[0]
		rest = rest[1:]
		switch name {
		case "", ".":
			continue
		case "..":
			at = filepath.Dir(at)
			continue
		}
		next, last := filepath.Join(at, name), len(rest) == 0
		fi, err := os.Lstat(next)
		if err != nil || othersPut(at, fi, last) {
			return at
		}
		if fi.Mode()&os.ModeSymlink == 0 {
			if last && shared(fi) {
				return at
			}
			at = next
			continue
		}
		to, err := os.Readlink(next)
		if links++; err != nil || links > 40 {
			return at
		}
		if filepath.IsAbs(to) {
			at = "/"
		}
		rest = append(strings.Split(to, "/"), rest...)
	}
	return ""
}

// othersPut says whether others can have what is called name in dir be theirs. In a folder like /tmp
// they can add names but not take away another's, which is not enough where programs are looked for.
func othersPut(dir string, name os.FileInfo, program bool) bool {
	fi, err := os.Stat(dir)
	return err != nil || shared(fi) && (program || fi.Mode()&os.ModeSticky == 0 || !rootsOrMine(fi) || !rootsOrMine(name))
}

func shared(fi os.FileInfo) bool {
	perm := fi.Mode().Perm()
	return !rootsOrMine(fi) || perm&0o002 != 0 || perm&0o020 != 0 && !closedGroup(fi)
}

func rootsOrMine(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && (st.Uid == 0 || int(st.Uid) == os.Geteuid())
}

// Where the system's own users and groups are.
var groupFile, passwdFile = "/etc/group", "/etc/passwd"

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
	groups, err := os.ReadFile(groupFile)
	if err != nil {
		return false
	}
	users, err := os.ReadFile(passwdFile)
	return err == nil && onlyIn(string(groups), string(users), strconv.Itoa(int(st.Gid)), strconv.Itoa(os.Geteuid()))
}

// onlyIn says whether the group gid has the user uid's name and nobody else in it, by the lines of
// the two files: a user is in the group that their own line names as well.
func onlyIn(groups, users, gid, uid string) bool {
	me := ""
	for line := range strings.Lines(users) {
		f := strings.Split(strings.TrimSpace(line), ":")
		switch {
		case len(f) < 4:
		case f[2] == uid && me == "":
			me = f[0]
		case f[2] != uid && f[3] == gid:
			return false
		}
	}
	found := false
	for line := range strings.Lines(groups) {
		f := strings.Split(strings.TrimSpace(line), ":")
		if len(f) < 4 || f[2] != gid {
			continue
		}
		found = true
		if f[0] != me || f[3] != "" && f[3] != me {
			return false
		}
	}
	return found && me != ""
}
