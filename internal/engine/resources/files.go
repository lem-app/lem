// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// A file the owner's browser puts on the machine through a terminal: a picture pasted into it,
// which goes to a folder of Lem's in the home folder and is deleted after a week, or a file
// dropped on it, which goes to the folder its program in front works in, or that of the session it
// was dropped on (terminalFolder): the one the page showed the user, or none. A new file only,
// never over another; no link followed on the way to the folder or in it; a folder the user owns;
// no control character or leading dash in its name; no execute bit; a temporary name until it is
// whole, and nothing left when it is not.

// MaxFileSize is the most one file may be.
const MaxFileSize = 1 << 30

// FileInto says where a file goes.
type FileInto string

const (
	IntoPaste FileInto = "paste"
	IntoHere  FileInto = "here"
)

const (
	pasteKeep = 7 * 24 * time.Hour
	// A temporary file of a write the engine did not live to end.
	partKeep    = 24 * time.Hour
	pastePrefix = "paste-"
	partPrefix  = ".lem-"
	partSuffix  = ".part"
	// Room for a "-100" and the temporary name's own length under the usual limit of 255.
	maxNameBytes = 200
	maxExtBytes  = 16
	// How many names "a-2.png", "a-3.png"... are tried before the write gives up.
	maxTries = 100
)

// PasteFolder is where pasted pictures go, under the home folder.
var PasteFolder = filepath.Join(".lem", "pasted")

type folderer interface {
	TakesFolders(ctx context.Context) bool
	Folder(ctx context.Context, id string) (folder, home string, err error)
}

func (m *Manager) takesFiles(ctx context.Context) bool {
	f, ok := m.terminals.(folderer)
	return ok && f.TakesFolders(ctx)
}

// filesNeedRestart says whether files are off only because the terminal service is too old to
// say where a terminal works, so the page asks for its restart and not for an update.
func (m *Manager) filesNeedRestart(ctx context.Context) bool {
	f, ok := m.terminals.(interface {
		FoldersNeedRestart(ctx context.Context) bool
	})
	return ok && f.FoldersNeedRestart(ctx)
}

// ErrFolderChanged refuses a dropped file whose terminal no longer works in the folder the
// page showed: written anyway, it would land somewhere the user was not told of.
var ErrFolderChanged = &resource.Error{Code: resource.ErrUnavailable, Message: "the terminal's folder changed"}

// OpenFile admits a write of size bytes for the owner's typing permit of terminal ref, and
// opens its temporary file. Anyone else, a guest who may type included, is refused as if the
// terminal did not exist. shown is the folder the page showed for a drop, which must still be
// the terminal's, or that of the session of key; a paste has neither.
func (m *Manager) OpenFile(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, key string, into FileInto, shown, name string, size int64) (*FileWrite, error) {
	return m.openFile(ctx, l, ref, key, into, shown, name, size)
}

func (m *Manager) openFile(ctx context.Context, l lease, ref protocol.Ref, key string, into FileInto, shown, name string, size int64) (*FileWrite, error) {
	folder, home, err := m.terminalFolder(ctx, l, ref, key)
	if err != nil {
		return nil, err
	}
	switch {
	case into == IntoPaste && shown == "" && key == "":
	case into == IntoHere && shown != "":
		if shown != folder {
			return nil, ErrFolderChanged
		}
	default:
		return nil, resource.Errorf(resource.ErrInvalidArgument, "no such place for a file", string(into))
	}
	if size < 0 || size > MaxFileSize {
		return nil, resource.Errorf(resource.ErrTooLarge, "a file is at most 1 GB", "")
	}
	now := m.cfg.Now()
	var dir *os.File
	perm := uint32(0o644)
	if into == IntoPaste {
		perm = 0o600
		name = pasteName(name, now)
		if dir, err = openPasteFolder(home); err == nil {
			sweepPastes(dir, now)
		}
	} else {
		name = SafeName(name)
		dir, err = openFolder(folder)
	}
	if err != nil {
		return nil, fileErr(err)
	}
	if into == IntoHere {
		err = ownFolder(dir)
	}
	if err != nil {
		_ = dir.Close()
		return nil, err
	}
	w, err := newFileWrite(dir, name, size, perm)
	if err != nil {
		_ = dir.Close()
		return nil, fileErr(err)
	}
	// A connection that ends takes its writes with it.
	go func() {
		select {
		case <-l.Done():
			w.Abort()
		case <-w.done:
		}
	}()
	return w, nil
}

// TerminalFolder says where a file dropped on terminal ref would go, or on the session of key in
// it, and the user's home, for the owner's typing permit only, as OpenFile.
func (m *Manager) TerminalFolder(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, key string) (folder, home string, err error) {
	return m.terminalFolder(ctx, l, ref, key)
}

// admitOwner admits the owner's typing permit of terminal ref and no one else's.
func (m *Manager) admitOwner(l lease, ref protocol.Ref) error {
	g, err := m.ownerOnly(l, ref)
	m.logAdmission(g, protocol.ActTerminalAttach, ref, err)
	return err
}

// ownerOnly is admitOwner without its journal entry.
func (m *Manager) ownerOnly(l lease, ref protocol.Ref) (protocol.Grant, error) {
	return m.ownerMay(l, protocol.ActTerminalAttach, ref, resource.KindTerminal)
}

// ownerMay admits the owner's own permit for act on ref, never one under a share.
func (m *Manager) ownerMay(l lease, act protocol.Action, ref protocol.Ref, kind resource.Kind) (protocol.Grant, error) {
	g, live := l.Grant()
	_, err := m.admit(g, live, act, ref, kind)
	if err == nil && (g.Principal != m.cfg.Owner || g.Via != "") {
		err = resource.NotFound()
	}
	return g, err
}

// terminalFolder is the folder of what the person sees in terminal ref: of the program in front,
// or of the pane in focus where that is a terminal multiplexer that says (innerFolder). With key, it
// is that of the session of key, which ref must have (hasSession): the folder its agent works in for
// one in a pane, whatever has the focus, and none in its place when that cannot be read, as no other
// was shown.
func (m *Manager) terminalFolder(ctx context.Context, l lease, ref protocol.Ref, key string) (folder, home string, err error) {
	if err := m.admitOwner(l, ref); err != nil {
		return "", "", err
	}
	folder, home, front, err := m.folderInFront(ctx, ref)
	if err != nil {
		return "", "", err
	}
	if key == "" {
		if pane := shownFolder(ctx, folder, home, front); isFolder(pane) {
			folder = pane
		}
		return folder, home, nil
	}
	if !m.agentView() || !m.hasSession(l, ref.ID, key) {
		return "", "", resource.NotFound()
	}
	in, proc, ok := m.agents.Where(key)
	if !ok {
		return "", "", resource.NotFound()
	}
	if in != ref.ID {
		if folder, ok = agentsFolder(proc); !ok || !typeable(folder) {
			return "", "", resource.Errorf(resource.ErrUnsupported, "the session's folder cannot be read", "")
		}
	}
	return folder, home, nil
}

func isFolder(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.IsDir()
}

// fronter says, with the folder, which program in front works there (innerFolder).
type fronter interface {
	FolderInFront(ctx context.Context, id string) (folder, home string, front int, err error)
}

// folderOf is where terminal ref works and the user's home, as the holder says.
func (m *Manager) folderOf(ctx context.Context, ref protocol.Ref) (folder, home string, err error) {
	folder, home, _, err = m.folderInFront(ctx, ref)
	return folder, home, err
}

// folderInFront is folderOf and the process ID of the program in front whose folder it is: 0
// when it is the shell's, or the holder does not say.
func (m *Manager) folderInFront(ctx context.Context, ref protocol.Ref) (folder, home string, front int, err error) {
	f, ok := m.terminals.(folderer)
	if !ok {
		return "", "", 0, resource.Errorf(resource.ErrUnsupported, "this terminal service cannot say where a terminal is", "")
	}
	if ff, ok := m.terminals.(fronter); ok {
		folder, home, front, err = ff.FolderInFront(ctx, ref.ID)
	} else {
		folder, home, err = f.Folder(ctx, ref.ID)
	}
	if err != nil {
		return "", "", 0, err
	}
	// The page types the path it is given: one that is not text, or would act as a key, is
	// refused before anything is written.
	if !typeable(folder) || !typeable(home) {
		return "", "", 0, resource.Errorf(resource.ErrUnsupported, "the folder's name cannot be typed", "")
	}
	return folder, home, front, nil
}

func fileErr(err error) error {
	switch {
	case errors.Is(err, unix.ELOOP):
		return resource.Errorf(resource.ErrPermissionDenied, "the way to the folder goes through a link", err.Error())
	case errors.Is(err, os.ErrPermission), errors.Is(err, unix.EROFS):
		return resource.Errorf(resource.ErrPermissionDenied, "no permission to write in this folder", err.Error())
	case errors.Is(err, unix.ENOSPC), errors.Is(err, unix.EDQUOT):
		return resource.Errorf(resource.ErrUnavailable, "the disk is full", err.Error())
	}
	return resource.Errorf(resource.ErrUnavailable, "the file could not be written", err.Error())
}

// SafeName is name as a file may be called: without control or format characters (a
// direction override among them), with no "/" and no leading dash or space, at most
// maxNameBytes long; "file" when nothing is left of it, or only "." or "..".
func SafeName(name string) string {
	var b strings.Builder
	for _, r := range name {
		switch {
		case r == utf8.RuneError, unicode.IsControl(r), unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp):
		case r == '/':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	s := strings.TrimRight(strings.TrimLeft(b.String(), "- "), " ")
	if s == "" || s == "." || s == ".." {
		return "file"
	}
	if len(s) <= maxNameBytes {
		return s
	}
	stem, ext := splitExt(s)
	if len(ext) > maxExtBytes {
		stem, ext = s, ""
	}
	return cutUTF8(stem, maxNameBytes-len(ext)) + ext
}

func typeable(path string) bool {
	if !utf8.ValidString(path) {
		return false
	}
	for _, r := range path {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return false
		}
	}
	return true
}

func splitExt(name string) (stem, ext string) {
	ext = filepath.Ext(name)
	if ext == name {
		return name, ""
	}
	return name[:len(name)-len(ext)], ext
}

func cutUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

var pictureExt = regexp.MustCompile(`^\.[a-z0-9]{1,8}$`)

// A pasted picture is named for when it came: the name a clipboard gives is "image.png" or
// nothing. Only its type is kept.
func pasteName(name string, now time.Time) string {
	ext := strings.ToLower(filepath.Ext(name))
	if !pictureExt.MatchString(ext) {
		ext = ".png"
	}
	return pastePrefix + now.Format("20060102-150405") + ext
}

// candidate is the name tried at the nth go: "a.png", then "a-2.png" and so on.
func candidate(name string, n int) string {
	if n == 1 {
		return name
	}
	stem, ext := splitExt(name)
	return stem + "-" + strconv.Itoa(n) + ext
}

const dirFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

// openFolder opens the folder at path, an absolute one, through no link at all: the folder a
// terminal works in is read from the kernel with every link already resolved (/proc's cwd on
// Linux, proc_pidinfo on macOS), so a link on the way is one put there after it was read.
func openFolder(path string) (*os.File, error) {
	fd, err := openNoLinks(path)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// walkFolder opens path one folder at a time from the root, each from the one before and none
// a link.
func walkFolder(path string) (int, error) {
	if !filepath.IsAbs(path) {
		return -1, unix.EINVAL
	}
	steps := strings.Split(path, "/")
	fd, err := unix.Open("/", searchFlags, 0)
	if err != nil {
		return -1, err
	}
	last := len(steps) - 1
	for last > 0 && steps[last] == "" {
		last--
	}
	for i, step := range steps {
		if step == "" {
			continue
		}
		if step == "." || step == ".." {
			_ = unix.Close(fd)
			return -1, unix.EINVAL
		}
		flags := searchFlags
		if i == last {
			flags = dirFlags
		}
		next, err := unix.Openat(fd, step, flags, 0)
		_ = unix.Close(fd)
		if err != nil {
			return -1, err
		}
		fd = next
	}
	if last == 0 {
		// The root itself: opened to search, it is opened again to write in.
		next, err := unix.Openat(fd, ".", dirFlags, 0)
		_ = unix.Close(fd)
		return next, err
	}
	return fd, nil
}

// ownFolder refuses a folder the user does not own, asked of the very folder a file will be
// written in: one in a place others share, as /tmp, could be another user's.
func ownFolder(dir *os.File) error {
	var st unix.Stat_t
	if err := unix.Fstat(int(dir.Fd()), &st); err != nil {
		return fileErr(err)
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR || int(st.Uid) != folderOwner() {
		return resource.Errorf(resource.ErrPermissionDenied, "the folder is not the user's", dir.Name())
	}
	return nil
}

// folderOwner is the user whose folder a dropped file may go in: the engine's own.
var folderOwner = os.Geteuid

// openPasteFolder opens PasteFolder under home, making what is missing of it for the user
// alone. Each step below home is opened from the one before, and none may be a link.
func openPasteFolder(home string) (*os.File, error) {
	fd, err := unix.Open(home, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: home, Err: err}
	}
	for _, step := range strings.Split(PasteFolder, string(filepath.Separator)) {
		if err := unix.Mkdirat(fd, step, 0o700); err != nil && !errors.Is(err, unix.EEXIST) {
			_ = unix.Close(fd)
			return nil, &os.PathError{Op: "mkdir", Path: step, Err: err}
		}
		next, err := unix.Openat(fd, step, dirFlags, 0)
		_ = unix.Close(fd)
		if err != nil {
			return nil, &os.PathError{Op: "open", Path: step, Err: err}
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), filepath.Join(home, PasteFolder)), nil
}

// sweepPastes deletes the pictures pasted more than a week ago, and what a write cut short
// by the engine's own end left. Only files of Lem's naming: anything else in the folder is
// the user's.
func sweepPastes(dir *os.File, now time.Time) {
	dfd := int(dir.Fd())
	fd, err := unix.Openat(dfd, ".", dirFlags, 0)
	if err != nil {
		return
	}
	list := os.NewFile(uintptr(fd), dir.Name())
	defer list.Close()
	names, _ := list.Readdirnames(10000)
	for _, n := range names {
		keep := pasteKeep
		switch {
		case strings.HasPrefix(n, pastePrefix):
		case strings.HasPrefix(n, partPrefix) && strings.HasSuffix(n, partSuffix):
			keep = partKeep
		default:
			continue
		}
		var st unix.Stat_t
		if unix.Fstatat(dfd, n, &st, unix.AT_SYMLINK_NOFOLLOW) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
			continue
		}
		if now.Sub(time.Unix(st.Mtim.Unix())) > keep {
			_ = unix.Unlinkat(dfd, n, 0)
		}
	}
}

// FileWrite is one file on its way: written under a temporary name in its folder, and given
// its own only when every byte said has come.
type FileWrite struct {
	mu    sync.Mutex
	dir   *os.File
	f     *os.File
	part  string
	name  string
	perm  uint32
	size  int64
	got   int64
	ended bool
	done  chan struct{}
}

var errFileEnded = errors.New("the file was ended")

func newFileWrite(dir *os.File, name string, size int64, perm uint32) (*FileWrite, error) {
	var r [16]byte
	_, _ = rand.Read(r[:])
	part := partPrefix + hex.EncodeToString(r[:]) + partSuffix
	fd, err := unix.Openat(int(dir.Fd()), part, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, perm)
	if err != nil {
		return nil, &os.PathError{Op: "create", Path: part, Err: err}
	}
	return &FileWrite{dir: dir, f: os.NewFile(uintptr(fd), part), part: part, name: name, perm: perm, size: size,
		done: make(chan struct{})}, nil
}

// Write adds p; more than the size said ends the write.
func (w *FileWrite) Write(p []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.ended {
		return errFileEnded
	}
	if int64(len(p)) > w.size-w.got {
		w.abortLocked()
		return resource.Errorf(resource.ErrInvalidArgument, "more than the size said", "")
	}
	if _, err := w.f.Write(p); err != nil {
		w.abortLocked()
		return fileErr(err)
	}
	w.got += int64(len(p))
	return nil
}

// Commit gives the whole file its name, the first of name, name-2... that nothing has, and
// says where it is. A file short of its size is removed.
func (w *FileWrite) Commit() (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.ended {
		return "", errFileEnded
	}
	if w.got != w.size {
		w.abortLocked()
		return "", resource.Errorf(resource.ErrInvalidArgument, "the file ended short", "")
	}
	if err := w.f.Close(); err != nil {
		w.f = nil
		w.abortLocked()
		return "", fileErr(err)
	}
	w.f = nil
	dfd := int(w.dir.Fd())
	for n := 1; n <= maxTries; n++ {
		name := candidate(w.name, n)
		// The name is taken with a file of its own first, which fails on anything already
		// there, a link included; the rename then replaces only that.
		fd, err := unix.Openat(dfd, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, w.perm)
		if errors.Is(err, unix.EEXIST) {
			continue
		}
		if err != nil {
			w.abortLocked()
			return "", fileErr(err)
		}
		_ = unix.Close(fd)
		if err := unix.Renameat(dfd, w.part, dfd, name); err != nil {
			_ = unix.Unlinkat(dfd, name, 0)
			w.abortLocked()
			return "", fileErr(err)
		}
		path := filepath.Join(w.dir.Name(), name)
		w.end()
		return path, nil
	}
	w.abortLocked()
	return "", resource.Errorf(resource.ErrUnavailable, "every name for the file is taken", "")
}

// Abort removes what was written. After Commit it does nothing.
func (w *FileWrite) Abort() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.abortLocked()
}

func (w *FileWrite) abortLocked() {
	if w.ended {
		return
	}
	if w.f != nil {
		_ = w.f.Close()
		w.f = nil
	}
	_ = unix.Unlinkat(int(w.dir.Fd()), w.part, 0)
	w.end()
}

func (w *FileWrite) end() {
	w.ended = true
	_ = w.dir.Close()
	close(w.done)
}
