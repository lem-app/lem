// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package herdr asks a herdr client in front of a terminal where herdr's focused pane works.
// herdr is a terminal multiplexer: the folder of the client process is herdr's own, not the
// folder of the pane the person sees, so a path printed in a pane is relative to that pane's.
//
// The server of the client's session answers on its socket API: one line of JSON for one line
// of JSON. Its answer is a candidate folder only, for a path the terminal's owner opened; the
// caller applies every rule it applies to any other path. Nothing that goes wrong is an error:
// the caller does as it would without herdr.
package herdr

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	// Wait is the most an exchange may take: it stands between a press and the viewer.
	Wait = 250 * time.Millisecond
	// The longest answer read. A pane's record is a few hundred bytes.
	maxAnswer = 64 << 10
	// The most of a process's arguments or environment read.
	maxProcText = 256 << 10
	request     = `{"id":"lem","method":"pane.current","params":{}}` + "\n"
)

// Folder is the folder of the pane in focus of the herdr client that is process pid, and whether
// there is one: pid is not a herdr client, or its server did not answer as herdr 0.8 does, in
// time, from a socket of this user's, with an absolute folder. home is the user's home, for a
// client whose environment does not say.
func Folder(ctx context.Context, pid int, home string) (string, bool) {
	if pid <= 1 {
		return "", false
	}
	ctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	sock, ok := inTime(ctx, func() (string, bool) { return clientSocket(pid, home) })
	if !ok {
		return "", false
	}
	return ask(ctx, sock)
}

// inTime is what f gives, if it gives it before ctx ends. Reading another process's arguments can
// wait in the kernel on that process's memory, as long as that memory takes to come (a file
// system that stopped answering). Nobody waits with it: past the deadline f is left to end when
// it ends, and what it finds goes into a buffered channel nobody reads. It holds nothing anyone
// else waits for.
func inTime[T any](ctx context.Context, f func() (T, bool)) (T, bool) {
	type found struct {
		v  T
		ok bool
	}
	ch := make(chan found, 1)
	go func() {
		v, ok := f()
		ch <- found{v, ok}
	}()
	select {
	case r := <-ch:
		return r.v, r.ok
	case <-ctx.Done():
		var zero T
		return zero, false
	}
}

// clientSocket is the API socket of the herdr client that is process pid, if it is one.
func clientSocket(pid int, home string) (string, bool) {
	if procName(pid) != "herdr" {
		return "", false
	}
	argv, ok := procText(pid, "cmdline")
	if !ok {
		return "", false
	}
	env, ok := procText(pid, "environ")
	if !ok {
		return "", false
	}
	return socketPath(argv, env, home)
}

// socketPath is the API socket of the session the client with arguments argv and environment
// env attached to, found as herdr finds it: `session attach <name>` or `--session <name>`, then
// HERDR_SOCKET_PATH, then HERDR_SESSION, then the default session, under herdr's folder in
// XDG_CONFIG_HOME or ~/.config. None for a client of a server on another machine (--remote), and
// none for anything but herdr's own screen: a command such as `herdr pane list` is not a client,
// and its other words are not herdr's sessions.
func socketPath(argv, env []string, home string) (string, bool) {
	var session string
	explicit := false
	if len(argv) >= 3 && argv[1] == "session" && argv[2] == "attach" {
		if len(argv) != 4 {
			return "", false
		}
		session, explicit = argv[3], true
	} else {
		for i := 1; i < len(argv); i++ {
			a := argv[i]
			switch {
			case !strings.HasPrefix(a, "-") || a == "--":
				// Another word is a command of herdr's, not its screen; "--" herdr does not start with.
				return "", false
			case a == "--remote" || strings.HasPrefix(a, "--remote="):
				return "", false
			case a == "--session" && i+1 < len(argv):
				session, explicit = argv[i+1], true
				i++
			case strings.HasPrefix(a, "--session="):
				session, explicit = strings.TrimPrefix(a, "--session="), true
			}
		}
	}
	vars := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			vars[k] = v
		}
	}
	if !explicit {
		if p := vars["HERDR_SOCKET_PATH"]; p != "" {
			return p, filepath.IsAbs(p)
		}
		session = vars["HERDR_SESSION"]
	}
	if session == "default" {
		session = ""
	}
	if session != "" && !validName(session) {
		if explicit {
			// herdr refuses to start with such a name.
			return "", false
		}
		session = ""
	}
	dir := ""
	if x := vars["XDG_CONFIG_HOME"]; x != "" {
		dir = filepath.Join(x, "herdr")
	} else {
		h := vars["HOME"]
		if h == "" {
			h = home
		}
		dir = filepath.Join(h, ".config", "herdr")
	}
	if !filepath.IsAbs(dir) {
		return "", false
	}
	if session != "" {
		dir = filepath.Join(dir, "sessions", session)
	}
	return filepath.Join(dir, "herdr.sock"), true
}

// validName is herdr's own rule for a session's name.
func validName(s string) bool {
	if s == "" || len(s) > 64 || s == "." || s == ".." {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// euid is the user whose herdr may be asked: the engine's own.
var euid = os.Geteuid

// Server is one herdr server, as the kernel names the process listening on its socket: two
// sockets with the same Server are the same server's.
type Server struct {
	PID   int
	Start uint64
}

// Runs says whether srv is still there: one that updated in place is another process.
func (srv Server) Runs() bool {
	start, ok := startOf(srv.PID)
	return ok && start == srv.Start
}

// dial connects to the server at sock, with the deadline of ctx on everything said there. The
// socket must be this user's, both the file and the process listening on it: another user's
// would be answering for terminals that are not theirs.
// What dial asks the kernel of the process that listens; a test plants other answers.
var peerCred, startOf = peerOf, procStart

func dial(ctx context.Context, sock string) (net.Conn, Server, bool) {
	var st unix.Stat_t
	if unix.Lstat(sock, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFSOCK || int(st.Uid) != euid() {
		return nil, Server{}, false
	}
	var d net.Dialer
	c, err := d.DialContext(ctx, "unix", sock)
	if err != nil {
		return nil, Server{}, false
	}
	uc, ok := c.(*net.UnixConn)
	uid, pid, err := 0, 0, error(nil)
	if ok {
		uid, pid, err = peerCred(uc)
	}
	if !ok || err != nil || uid != euid() || pid <= 1 {
		_ = c.Close()
		return nil, Server{}, false
	}
	start, ok := startOf(pid)
	if !ok {
		_ = c.Close()
		return nil, Server{}, false
	}
	if deadline, there := ctx.Deadline(); there && c.SetDeadline(deadline) != nil {
		_ = c.Close()
		return nil, Server{}, false
	}
	return c, Server{pid, start}, true
}

// call sends one request to the server at sock and reads its one answer, within Wait.
func call(ctx context.Context, sock, req string) ([]byte, Server, bool) {
	ctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	c, srv, ok := dial(ctx, sock)
	if !ok {
		return nil, Server{}, false
	}
	defer c.Close()
	if _, err := c.Write([]byte(req)); err != nil {
		return nil, Server{}, false
	}
	// Past maxAnswer without the line's end, the read ends short of it and nothing is taken.
	line, err := bufio.NewReader(io.LimitReader(c, maxAnswer+1)).ReadBytes('\n')
	if err != nil || len(line) > maxAnswer {
		return nil, Server{}, false
	}
	return line, srv, true
}

// ask asks the server at sock for its focused pane and says where it works.
func ask(ctx context.Context, sock string) (string, bool) {
	line, _, ok := call(ctx, sock, request)
	if !ok {
		return "", false
	}
	return parse(line)
}

// parse takes the answer to pane.current: the pane must be the focused one, and its folder
// absolute, clean and text. The folder of the process in front of the pane comes first, as
// Lem's own; then the pane's.
func parse(line []byte) (string, bool) {
	if len(line) > maxAnswer {
		return "", false
	}
	var a struct {
		ID     string `json:"id"`
		Result *struct {
			Type string `json:"type"`
			Pane *struct {
				Focused       bool    `json:"focused"`
				Cwd           *string `json:"cwd"`
				ForegroundCwd *string `json:"foreground_cwd"`
			} `json:"pane"`
		} `json:"result"`
	}
	if json.Unmarshal(bytes.TrimSpace(line), &a) != nil || a.ID != "lem" || a.Result == nil ||
		a.Result.Type != "pane_current" || a.Result.Pane == nil || !a.Result.Pane.Focused {
		return "", false
	}
	for _, p := range []*string{a.Result.Pane.ForegroundCwd, a.Result.Pane.Cwd} {
		if p != nil && filepath.IsAbs(*p) && filepath.Clean(*p) == *p && utf8.ValidString(*p) &&
			!strings.ContainsRune(*p, utf8.RuneError) && !strings.ContainsRune(*p, 0) {
			return *p, true
		}
	}
	return "", false
}
