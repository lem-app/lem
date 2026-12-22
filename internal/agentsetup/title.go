// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/unix"
)

const maxSession = 64 << 10

// SessionTitle is what the Claude Code of process pid calls its session id: the user's own name
// for it, or the one it was given by its first message. "" is for one it has not named yet, and
// for a file that is not there or not to be trusted. torn says that the file was caught half
// written, as Claude writes over the old text in place: what it said before may still hold.
//
// No event a plugin gets has the title, so it is read where Claude keeps it for itself, a file a
// process. What that says is any program's of this user's to write, and its format is Claude's own
// affair: whatever is not understood is no title. Only this one file is ever opened, by the
// kernel's number for the process, and the folder never listed: beside it are files with secrets.
func (s *Setup) SessionTitle(pid int, id string) (title string, torn bool) {
	return sessionTitle(s.ConfigDir, pid, id, os.Geteuid())
}

func sessionTitle(config string, pid int, id string, user int) (title string, torn bool) {
	if pid <= 0 || id == "" {
		return "", false
	}
	path := filepath.Join(config, "sessions", strconv.Itoa(pid)+".json")
	// Not through a link, and without waiting for whoever writes to a pipe.
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", false
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || int(st.Uid) != user || st.Mode&0o002 != 0 {
		return "", false
	}
	body, err := io.ReadAll(io.LimitReader(f, maxSession+1))
	if err != nil || len(body) > maxSession {
		return "", false
	}
	if !json.Valid(body) {
		return "", true
	}
	// Each member on its own, so that one of another type than today's spoils no other.
	var m map[string]json.RawMessage
	_ = json.Unmarshal(body, &m)
	text := func(key string) (s string) {
		_ = json.Unmarshal(m[key], &s)
		return s
	}
	var of int
	if json.Unmarshal(m["pid"], &of) != nil || of != pid || text("sessionId") != id {
		return "", false
	}
	// The folder's name and a number, until there is a title.
	if text("nameSource") == "derived" {
		return "", false
	}
	return text("name"), false
}
