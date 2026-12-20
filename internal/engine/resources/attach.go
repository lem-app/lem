// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// A message from the Agent view may name files that went to the machine first, over the file
// stream: a picture pasted, in the paste folder, or a file in the terminal's folder. The agent is
// given their paths, so only the terminal's owner may name any, as only they may put files there:
// a guest who may type gets no way to hand the agent a file. The paths are kept to those two
// places, each a file reached through no link, so that a page names only what it sent or what the
// terminal's folder holds. None of it keeps anything from the owner, whose agent may read their
// files anyway.

// How long the holder has to say where the terminal works.
const attachWait = 5 * time.Second

// attachments checks, for each action of the page on lease l, the files it names.
func (m *Manager) attachments(l lease, ref protocol.Ref) agent.Attach {
	return func(paths []string) string {
		ctx, cancel := context.WithTimeout(context.Background(), attachWait)
		defer cancel()
		// Only a refusal is journalled, as for every action of the page's.
		if g, err := m.ownerOnly(l, ref); err != nil {
			m.logAdmission(g, protocol.ActTerminalAttach, ref, err)
			return "unsupported"
		}
		folder, home, err := m.folderOf(ctx, ref)
		if resource.CodeOf(err) == resource.ErrNotFound {
			// The terminal is gone.
			return "unsupported"
		}
		if err != nil {
			return "failed"
		}
		for _, p := range paths {
			if !attachable(p, folder, home) {
				return "invalid"
			}
		}
		return ""
	}
}

// attachable says whether path is a picture Lem pasted or a file under folder, there now as a
// regular file, with no link on the way from the place it is in. A hard link is the file itself,
// one the user could name by its own path: it is taken.
func attachable(path, folder, home string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || !typeable(path) || strings.ContainsRune(path, utf8.RuneError) {
		return false
	}
	pasted := filepath.Join(home, PasteFolder)
	if filepath.Dir(path) == pasted && strings.HasPrefix(filepath.Base(path), pastePrefix) {
		// The home folder is taken as it is, as when the picture was written.
		fd, err := unix.Open(home, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		return err == nil && regularBelow(fd, strings.TrimPrefix(path, home+"/"))
	}
	base := folder + "/"
	if folder == "/" {
		base = "/"
	}
	if !strings.HasPrefix(path, base) {
		return false
	}
	fd, err := openNoLinks(folder)
	return err == nil && regularBelow(fd, strings.TrimPrefix(path, base))
}

// regularBelow says whether rel, from the folder open as fd, is a regular file reached through
// no link. It closes fd.
func regularBelow(fd int, rel string) bool {
	steps := strings.Split(rel, "/")
	for _, step := range steps[:len(steps)-1] {
		next, err := unix.Openat(fd, step, searchFlags, 0)
		_ = unix.Close(fd)
		if err != nil {
			return false
		}
		fd = next
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	return unix.Fstatat(fd, steps[len(steps)-1], &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFREG
}
