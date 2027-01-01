// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A folder the owner's browser lists through a terminal, for its Files panel: the names in it,
// with each one's kind, size and time, and nothing of what is in them. The panel starts at the
// terminal's folder and goes down into folders it was shown, and up.
//
// Unlike a read, no link is followed anywhere on the way: the panel only ever asks for a path it
// was given, the terminal's folder, which the kernel gives with every link resolved, or the
// folders below and above one it was shown, so a link on the way is one the listing showed as a
// link, or one put there since. Each name is looked at itself, never through a link, and a link
// is said to be one and no more: not where it points, nor what is there. The one exception is
// home itself, the start when the terminal's folder cannot be read: it is opened as the system
// names it (/home being a link is common), and the path given back is its own, links resolved.

// The most names one listing gives, and the most bytes it may be; past either, more is true.
const (
	MaxListEntries = wire.MaxListEntries
	MaxListBytes   = wire.MaxListBytes
)

// What a listing holds back for its own members beside the names: two paths of at most
// maxReadPath bytes, each escaped at worst to six bytes a byte, and the rest.
const listReserve = 2*6*maxReadPath + 256

// FolderEntry is one name in a folder.
type FolderEntry struct {
	Name string `json:"name"`
	// Kind is "dir", "file", "link" or "other" (a device, FIFO or socket).
	Kind string `json:"kind"`
	// Size is a file's, 0 for anything else.
	Size int64 `json:"size"`
	// MTime is when it was last changed, in seconds since 1970.
	MTime int64 `json:"mtime"`
}

// FolderList is one folder's listing.
type FolderList struct {
	// Path is the folder's own absolute path; Home the user's home folder.
	Path    string        `json:"path"`
	Home    string        `json:"home"`
	Entries []FolderEntry `json:"entries"`
	// More says the folder has names past what is given; Unnamed counts the names left out
	// because they cannot be shown as text.
	More    bool `json:"more"`
	Unnamed int  `json:"unnamed"`
}

// JSON is the listing as it goes to the page: at most MaxListBytes.
func (fl *FolderList) JSON() []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(fl)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}

// ListHome asks for the user's home folder.
const ListHome = "~"

// ListFolder lists a folder for the owner's typing permit of terminal ref: "" the folder a file
// dropped on the terminal goes to (terminalFolder), ListHome the user's home, or an absolute path. Anyone else, a guest
// who may type included, is refused as if the terminal did not exist.
func (m *Manager) ListFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string) (*FolderList, error) {
	return m.listFolder(ctx, l, ref, path)
}

func (m *Manager) listFolder(ctx context.Context, l lease, ref protocol.Ref, path string) (*FolderList, error) {
	folder, home, err := m.terminalFolder(ctx, l, ref, "")
	if err != nil {
		return nil, err
	}
	var fd int
	switch {
	case path == "":
		fd, err = openNoLinks(folder)
	case path == ListHome:
		fd, err = unix.Open(home, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	default:
		bad := resource.Errorf(resource.ErrInvalidArgument, "this path cannot be listed", "")
		if len(path) > maxReadPath || !filepath.IsAbs(path) || !typeable(path) || strings.ContainsRune(path, utf8.RuneError) {
			return nil, bad
		}
		fd, err = openNoLinks(filepath.Clean(path))
	}
	if err != nil {
		return nil, listErr(err)
	}
	dir := os.NewFile(uintptr(fd), path)
	defer dir.Close()
	own, err := fdPath(fd)
	if err != nil {
		return nil, resource.Errorf(resource.ErrUnavailable, "the folder could not be read", err.Error())
	}
	if !filepath.IsAbs(own) || len(own) > maxReadPath || !typeable(own) || strings.ContainsRune(own, utf8.RuneError) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "this path cannot be listed", "")
	}
	fl := &FolderList{Path: own, Home: home, Entries: []FolderEntry{}}
	// One more than may be given, to know whether there are more.
	names, err := dir.Readdirnames(MaxListEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, listErr(err)
	}
	if len(names) > MaxListEntries {
		names = names[:MaxListEntries]
		fl.More = true
	}
	used := listReserve
	for _, n := range names {
		// A name that is not text, or would hide what it is, is counted and left out: shown as
		// anything else it would name another file.
		if !typeable(n) || strings.ContainsRune(n, utf8.RuneError) {
			fl.Unnamed++
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstatat(fd, n, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			// Gone since it was listed.
			continue
		}
		e := FolderEntry{Name: n, Kind: "other", MTime: st.Mtim.Sec}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			e.Kind = "dir"
		case unix.S_IFREG:
			e.Kind, e.Size = "file", st.Size
		case unix.S_IFLNK:
			e.Kind = "link"
		}
		b, _ := json.Marshal(e)
		if used+len(b)+1 > MaxListBytes {
			fl.More = true
			break
		}
		used += len(b) + 1
		fl.Entries = append(fl.Entries, e)
	}
	return fl, nil
}

func listErr(err error) error {
	switch {
	case errors.Is(err, unix.ENOENT):
		return resource.NotFound()
	case errors.Is(err, unix.ENOTDIR):
		return resource.Errorf(resource.ErrUnsupported, "only a folder can be listed", "")
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV):
		return resource.Errorf(resource.ErrUnsupported, "the way to the folder goes through a link", "")
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM):
		return resource.Errorf(resource.ErrPermissionDenied, "no permission to read this folder", err.Error())
	}
	return resource.Errorf(resource.ErrUnavailable, "the folder could not be read", err.Error())
}
