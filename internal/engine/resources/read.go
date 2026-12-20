// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A file the owner's browser reads through a terminal: a path in the terminal's output, opened
// in a viewer or downloaded. Only a regular file, named as the text names it: no link at the
// last step, no device, FIFO or socket, read to the size it had when it was opened.
//
// Links in the folders on the way are followed. The reader is the owner, who may read whatever
// such a link reaches anyway, and folders reached through links are common (macOS's /tmp and
// /var, a project on another disk). The last step is not: a link there would show one file
// under another's name, so a printed "notes.txt" could open a key. And the path the viewer is
// given is the open file's own, every link on the way resolved: "docs/id_ed25519", where docs
// is a link to ~/.ssh, shows as ~/.ssh/id_ed25519.

// MaxViewSize is the most a file may be to be shown; past it, only downloaded.
const MaxViewSize = wire.MaxViewSize

// The longest path a read may give.
const maxReadPath = 4096

// FileRead is one file being read: its bytes up to Size, then io.EOF.
type FileRead struct {
	// Path is the open file's own absolute path, links resolved; Home the user's home folder.
	Path, Home string
	// Size is the file's size when it was opened; Bytes says whether they follow.
	Size  int64
	Bytes bool

	mu   sync.Mutex
	f    *os.File
	r    io.Reader
	done chan struct{}
}

// Read gives the file's next bytes; after Close, io.ErrClosedPipe.
func (r *FileRead) Read(p []byte) (int, error) {
	r.mu.Lock()
	f, rd := r.f, r.r
	r.mu.Unlock()
	if f == nil {
		return 0, io.ErrClosedPipe
	}
	return rd.Read(p)
}

// Info says what was opened.
func (r *FileRead) Info() (path, home string, size int64, bytes bool) {
	return r.Path, r.Home, r.Size, r.Bytes
}

// Done is closed when the read ends.
func (r *FileRead) Done() <-chan struct{} { return r.done }

// Close ends the read; it may be called more than once.
func (r *FileRead) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.f == nil {
		return nil
	}
	err := r.f.Close()
	r.f = nil
	close(r.done)
	return err
}

// OpenRead opens path for the owner's typing permit of terminal ref: an absolute path, one under
// "~/", or one relative to the folder of the terminal's program in front, or of the pane in focus
// when that program is a terminal multiplexer that says where it is (innerFolder). whole asks for every
// byte, to download; else the bytes come only for a file of at most MaxViewSize. Anyone else, a
// guest who may type included, is refused as if the terminal did not exist.
func (m *Manager) OpenRead(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string, whole bool) (*FileRead, error) {
	return m.openRead(ctx, l, ref, path, whole)
}

func (m *Manager) openRead(ctx context.Context, l lease, ref protocol.Ref, path string, whole bool) (*FileRead, error) {
	if err := m.admitOwner(l, ref); err != nil {
		return nil, err
	}
	folder, home, front, err := m.folderInFront(ctx, ref)
	if err != nil {
		return nil, err
	}
	if front != 0 && relative(path) {
		// A pane's folder replaces the terminal's only as the place a relative path starts
		// from: whatever it says, the file is opened as an absolute path naming it would be.
		if inner, ok := innerFolder(ctx, front, home); ok && typeable(inner) {
			folder = inner
		}
	}
	abs, err := readTarget(path, folder, home)
	if err != nil {
		return nil, err
	}
	f, size, err := openRegular(abs)
	if err != nil {
		return nil, err
	}
	// The page shows this name: one that is not text, or would hide what it is, reads nothing.
	own, err := fdPath(int(f.Fd()))
	if err != nil || !filepath.IsAbs(own) || !typeable(own) || strings.ContainsRune(own, utf8.RuneError) {
		_ = f.Close()
		if err != nil {
			return nil, resource.Errorf(resource.ErrUnavailable, "the file could not be read", err.Error())
		}
		return nil, resource.Errorf(resource.ErrInvalidArgument, "this path cannot be read", "")
	}
	r := &FileRead{Path: own, Home: home, Size: size, Bytes: whole || size <= MaxViewSize, f: f, done: make(chan struct{})}
	r.r = io.LimitReader(f, size)
	if !r.Bytes {
		r.r = io.LimitReader(f, 0)
	}
	// A connection that ends takes its reads with it.
	go func() {
		select {
		case <-l.Done():
			_ = r.Close()
		case <-r.done:
		}
	}()
	return r, nil
}

// readTarget is the absolute path that path names, as text in the terminal names it. A path that
// is not text, or has a character that could hide what it is, names nothing.
func readTarget(path, folder, home string) (string, error) {
	bad := resource.Errorf(resource.ErrInvalidArgument, "this path cannot be read", "")
	// U+FFFD stands in for bytes that were not UTF-8: it would name another file.
	if path == "" || len(path) > maxReadPath || !typeable(path) || strings.ContainsRune(path, utf8.RuneError) {
		return "", bad
	}
	switch {
	case filepath.IsAbs(path):
	case path == "~" || strings.HasPrefix(path, "~/"):
		path = filepath.Join(home, path[1:])
	default:
		path = filepath.Join(folder, path)
	}
	path = filepath.Clean(path)
	if !filepath.IsAbs(path) {
		return "", bad
	}
	return path, nil
}

// relative says whether path starts from the terminal's folder (readTarget).
func relative(path string) bool {
	return !filepath.IsAbs(path) && path != "~" && !strings.HasPrefix(path, "~/")
}

// openRegular opens the regular file at path and says its size. Nothing else is opened at all:
// opening a device or a FIFO can block, or do something.
func openRegular(path string) (*os.File, int64, error) {
	var before unix.Stat_t
	if err := unix.Lstat(path, &before); err != nil {
		return nil, 0, readErr(err)
	}
	if before.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, 0, notAFile()
	}
	// O_NONBLOCK and O_NOCTTY in case it is swapped for something else meanwhile, which the
	// check after the open then refuses.
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, 0, readErr(err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		_ = unix.Close(fd)
		return nil, 0, readErr(err)
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG || st.Dev != before.Dev || st.Ino != before.Ino {
		_ = unix.Close(fd)
		return nil, 0, notAFile()
	}
	return os.NewFile(uintptr(fd), path), st.Size, nil
}

func notAFile() error {
	return resource.Errorf(resource.ErrUnsupported, "only a file can be read", "")
}

func readErr(err error) error {
	switch {
	case errors.Is(err, unix.ENOENT), errors.Is(err, unix.ENOTDIR):
		return resource.NotFound()
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM):
		return resource.Errorf(resource.ErrPermissionDenied, "no permission to read this file", err.Error())
	case errors.Is(err, unix.ELOOP):
		return notAFile()
	}
	return resource.Errorf(resource.ErrUnavailable, "the file could not be read", err.Error())
}
