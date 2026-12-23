// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	linkName   = "lem-agent"
	linkSchema = 1
)

// kind is what there is to know of an agent that loads what stands in a folder of its own.
type kind struct {
	id, name string
	program  string
	own      []string // folders of the home that its installers alone put the program in
	packages []string // npm's names for it
	min      string   // the first version that loads the plugin
	inside   func(io.Reader) (string, error)
	config   func(home string, env map[string]string) string
	plugins  string // the folder of config it loads plugins from
	files    func() map[string][]byte
}

// Link is the plugin of such an agent: one link in that folder, to the plugin's files in Lem's.
// The agent finds it there by itself, so no setting of the agent's is read or written, and a newer
// engine writes in Lem's own folder alone. The link is made only where nothing stands, in a folder
// that is this user's and no link itself, and only a link to exactly Lem's folder is removed.
type Link struct {
	kind
	Lib       string   // Lem's own folder, the installer's
	ConfigDir string   // the agent's
	Programs  []string // where its program may be
	Plugin    map[string][]byte

	reading sync.Mutex
	seen    map[string]readProgram // by this process, those that told no version among them
}

type linkRecord struct {
	Schema int    `json:"schema"`
	Link   string `json:"link"`
	// How many of the folders the link is in were not there before, and go again once empty.
	Made int `json:"made"`
	// The plugin's files as written.
	Tree string `json:"tree"`
	// From before the first of it is there until all of it is: an adding cut short, to go on with.
	Pending bool `json:"pending,omitempty"`
}

func (l *Link) ID() string   { return l.id }
func (l *Link) Name() string { return l.name }

func (l *Link) store() store { return store{l.Lib, l.id} }

func (l *Link) link() string { return filepath.Join(l.ConfigDir, l.plugins, linkName) }

func (l *Link) want() []File {
	files := []File{}
	for name, b := range l.Plugin {
		files = append(files, File{Name: name, Size: len(b), SHA256: shaOf(b)})
	}
	slices.SortFunc(files, func(a, b File) int { return strings.Compare(a.Name, b.Name) })
	return files
}

// linkProgram is the agent as far as Lem may go by it: one that another user could have put there
// does not count, and shared is the folder of theirs.
type linkProgram struct {
	program
	shared string
	read   map[string]readProgram // those whose bytes told their version
}

// readProgram is a program as it was when its bytes told its version. Its time of change is the
// system's own: OpenCode's installer gives every version's file the same time of writing and one
// size could come twice.
type readProgram struct {
	Inode   uint64 `json:"inode"`
	Size    int64  `json:"size"`
	Changed int64  `json:"changed"`
	Version string `json:"version"`
}

// reader tells versions from programs' bytes, or from known where a program is as it was then.
func (l *Link) reader(known, read map[string]readProgram) func(string) string {
	return func(path string) string {
		l.reading.Lock()
		defer l.reading.Unlock()
		var st unix.Stat_t
		if unix.Stat(path, &st) != nil {
			return ""
		}
		now := readProgram{Inode: st.Ino, Size: st.Size, Changed: st.Ctim.Nano()}
		if was, ok := l.seen[path]; ok {
			now.Version = was.Version
			if now == was {
				if was.Version != "" {
					read[path] = was
				}
				return was.Version
			}
		}
		if was, ok := known[path]; ok && versionRE.MatchString(was.Version) {
			now.Version = was.Version
			if now == was {
				read[path] = was
				return was.Version
			}
		}
		f, err := openRegular(path, 1<<30)
		if err != nil {
			return ""
		}
		defer f.Close()
		if now.Version, err = l.inside(f); err != nil {
			return ""
		}
		if now.Version != "" {
			read[path] = now
		}
		if l.seen == nil {
			l.seen = map[string]readProgram{}
		}
		maps.DeleteFunc(l.seen, func(was string, _ readProgram) bool { return !isProgram(was) })
		l.seen[path] = now
		return now.Version
	}
}

func (l *Link) find() linkProgram {
	p := linkProgram{read: map[string]readProgram{}}
	var safe []string
	for _, at := range l.Programs {
		if !isProgram(at) {
			continue
		}
		if dir := othersWrite(at); dir != "" {
			p.shared = dir
			continue
		}
		safe = append(safe, at)
	}
	p.program = find(safe, l.min, l.reader(l.store().readPrograms(), p.read), l.packages...)
	return p
}

func refuse(c Code, what, fix string) error { return &Error{Code: c, What: what, fix: fix} }

// advise ends a refusal with what the user can do about it, and then to have a done.
func (l *Link) advise(a Action, err error) error {
	var e *Error
	if !errors.As(err, &e) || e.fix == "" {
		return err
	}
	again := map[Action]string{Install: "add", Remove: "remove"}[a]
	return fail(e.Code, e.What+": "+e.fix+", then run lem plugin "+again+" "+l.id, e.Err)
}

// spot is where the link is to be, as it is now.
type spot struct {
	Base  string   // the nearest folder there is, the links on the way to it resolved
	Below []string // from there to the folder of the plugins
	Makes int      // how many of those are not there
	Taken bool     // something has the link's name
	To    string   // where that leads, when it is a link
}

// enter opens the folder called name in r, and nothing in its place that is not one of this user's.
func (l *Link) enter(r *os.Root, name, path string) (*os.Root, error) {
	fi, err := r.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !fi.IsDir() {
		return nil, refuse(CodeUnsafe, path+" is not a folder but a link or a file, and Lem writes only in "+l.name+"'s own folder", "make it a folder")
	}
	if beforeOpen != nil {
		beforeOpen(path)
	}
	in, err := r.OpenRoot(name)
	if err != nil {
		return nil, fail(CodeUnsafe, path+" cannot be opened", err)
	}
	now, err := in.Stat(".")
	if err != nil || !os.SameFile(fi, now) {
		_ = in.Close()
		return nil, ErrChanged
	}
	if !mine(now) {
		_ = in.Close()
		return nil, refuse(CodeUnsafe, path+" belongs to another user", "make it yours")
	}
	return in, nil
}

func mine(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid()
}

// walk opens the folder of the plugins, or the last one on the way to it that is there, and says how
// many are not.
func (l *Link) walk(base string, below []string) (r *os.Root, missing int, err error) {
	if r, err = os.OpenRoot(base); err != nil {
		return nil, 0, fail(CodeUnsafe, base+" cannot be opened", err)
	}
	if fi, err := r.Stat("."); err != nil || !mine(fi) {
		_ = r.Close()
		return nil, 0, refuse(CodeUnsafe, base+" belongs to another user", "make it yours")
	}
	path := base
	for i, name := range below {
		path = filepath.Join(path, name)
		in, err := l.enter(r, name, path)
		if errors.Is(err, fs.ErrNotExist) {
			return r, len(below) - i, nil
		}
		_ = r.Close()
		if err != nil {
			return nil, 0, err
		}
		r = in
	}
	return r, 0, nil
}

// spotOf looks at where link is to be. The folder of the agent's settings may be a link, which is
// the user's way of keeping it elsewhere; what is in it may not.
func (l *Link) spotOf(link string) (*spot, error) {
	plugins := filepath.Dir(link)
	s := &spot{Below: []string{filepath.Base(plugins)}}
	for at := filepath.Dir(plugins); ; at = filepath.Dir(at) {
		real, err := filepath.EvalSymlinks(at)
		if err == nil {
			s.Base = real
			break
		}
		if _, there := os.Lstat(at); !errors.Is(err, fs.ErrNotExist) || there == nil {
			return nil, refuse(CodeUnsafe, at+" leads to no folder", "make it one")
		}
		s.Below = append([]string{filepath.Base(at)}, s.Below...)
	}
	r, missing, err := l.walk(s.Base, s.Below)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	if s.Makes = missing; missing > 0 {
		return s, nil
	}
	if _, err := r.Lstat(linkName); err == nil {
		s.Taken = true
		s.To, _ = r.Readlink(linkName)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, fail(CodeUnsafe, link+" cannot be read", err)
	}
	return s, nil
}

// linkFound is what there is now.
type linkFound struct {
	rec      *linkRecord
	link     string
	spot     *spot
	spotErr  error
	files    []File
	filesErr error
}

func (f *linkFound) ours(l *Link) bool { return f.spot != nil && f.spot.To == l.store().folder() }

func (l *Link) look(r *os.Root) *linkFound {
	f := &linkFound{link: l.link()}
	if rec := (linkRecord{}); l.store().readRecord(r, &rec) && rec.Schema == linkSchema && filepath.IsAbs(rec.Link) &&
		filepath.Base(rec.Link) == linkName && filepath.Base(filepath.Dir(rec.Link)) == l.plugins {
		f.rec, f.link = &rec, rec.Link // where it was agreed to, whatever this process's own setting
	}
	f.files, f.filesErr = l.store().files(r)
	f.spot, f.spotErr = l.spotOf(f.link)
	return f
}

func (l *Link) Look() (Status, error) {
	p := l.find()
	st := Status{Version: p.version}
	r, err := l.store().open()
	if err != nil {
		return st, err
	}
	defer r.Close()
	f := l.look(r)
	if p.old {
		st.Note = "needs " + l.name + " " + l.min + " or later"
	}
	broken := func(why string) (Status, error) {
		st.State, st.Why = Broken, why
		return st, nil
	}
	switch {
	case !f.ours(l) && f.rec != nil && f.spotErr != nil:
		return broken(WhyFolder)
	case !f.ours(l):
		if !l.Here() {
			st.State = NoAgent
			return st, nil
		}
		st.State = NotInstalled
		if _, err := l.planInstall(f, p); err != nil {
			st.Why = string(CodeOf(err))
		}
		return st, nil
	case p.old:
		return broken(WhyOld)
	case f.rec == nil:
		return broken(WhyRecord)
	case f.filesErr != nil || len(f.files) == 0 || digest(f.files) != f.rec.Tree:
		return broken(WhyFiles)
	case digest(l.want()) != f.rec.Tree:
		st.State = Outdated
		return st, nil
	}
	st.State = Installed
	return st, nil
}

// Here goes by the agent's program, or the folder it made when it ran.
func (l *Link) Here() bool {
	_, err := os.Stat(l.ConfigDir)
	return l.hasProgram() || err == nil
}

func (l *Link) Found() bool { return l.hasProgram() }

func (l *Link) hasProgram() bool { return slices.ContainsFunc(l.Programs, isProgram) }

func (l *Link) tooOld(p linkProgram) string {
	return l.name + " " + p.version + " is too old for it, and " + l.min + " or later is needed"
}

func (l *Link) Plan(a Action) (*Plan, error) {
	r, err := l.store().open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	p, _, err := l.plan(r, a)
	return p, l.advise(a, err)
}

func (l *Link) plan(r *os.Root, a Action) (*Plan, *linkFound, error) {
	f := l.look(r)
	var p *Plan
	var err error
	switch a {
	case Install:
		p, err = l.planInstall(f, l.find())
	case Remove:
		p, err = l.planRemove(f)
	default:
		err = fail(CodeFailed, "no such action", nil)
	}
	if err != nil {
		return nil, nil, err
	}
	p.Action, p.Folder = a, l.store().folder()
	p.Digest = digest(struct {
		Plan   *Plan
		At     string
		Spot   *spot
		Record *linkRecord
	}{p, f.link, f.spot, p.linked})
	return p, f, nil
}

func (l *Link) planInstall(f *linkFound, p linkProgram) (*Plan, error) {
	switch {
	case !p.found && p.shared != "":
		return nil, refuse(CodeUnsafe, l.name+" is in a folder that other users of this machine can write, "+p.shared, "install it in one of your own")
	case !l.Here():
		return nil, refuse(CodeNoAgent, l.name+" was not found on this machine", "install it")
	case p.old:
		return nil, refuse(CodeOldAgent, l.tooOld(p), "update "+l.name)
	case len(l.Plugin) == 0:
		return nil, fail(CodeFailed, "this engine has no plugin", nil)
	case f.spotErr != nil:
		return nil, f.spotErr
	case f.spot.Taken && !f.ours(l):
		return nil, refuse(CodeConflict, f.link+" is there already and is not Lem's, so Lem leaves it alone", "move it away")
	}
	files := l.want()
	rec := &linkRecord{Schema: linkSchema, Link: f.link, Tree: digest(files), Made: f.spot.Makes}
	if f.rec != nil {
		rec.Made = max(rec.Made, f.rec.Made)
	}
	return &Plan{Files: files, Link: f.link, linked: rec}, nil
}

func (l *Link) planRemove(f *linkFound) (*Plan, error) {
	switch {
	case !f.ours(l) && f.rec == nil && f.files == nil && f.filesErr == nil:
		return nil, fail(CodeNotInstalled, "it is not installed", nil)
	case f.spotErr != nil:
		return nil, f.spotErr
	}
	p := &Plan{Files: f.files}
	if p.Files == nil {
		p.Files = []File{}
	}
	if f.ours(l) {
		p.Link = f.link
	}
	return p, nil
}

func (l *Link) Apply(a Action, agreed string) error {
	return l.advise(a, l.store().locked(func(r *os.Root) error {
		p, f, err := l.plan(r, a)
		if err != nil {
			return err
		}
		if agreed == "" || agreed != p.Digest {
			return ErrChanged
		}
		if a == Remove {
			return l.store().takeOut(r, func() error { return l.apply(r, p, f) })
		}
		if err := l.apply(r, p, f); err != nil {
			return err
		}
		return l.store().forget(r)
	}))
}

// AddNow adds it for an install or an update of Lem on a machine with the agent. It adds nothing,
// and says nothing, where the agent's program is not, or where the user said no or once agreed to
// it. One whose version cannot be told gets it: on one too old the plugin itself does nothing.
func (l *Link) AddNow() (*Plan, error) {
	var p *Plan
	err := l.store().locked(func(r *os.Root) error {
		if l.store().declined(r) {
			return nil
		}
		if !l.hasProgram() {
			return nil
		}
		switch f := l.look(r); {
		case f.rec != nil && f.rec.Pending && f.ours(l):
			f.rec.Pending = false
			return l.store().writeRecord(r, f.rec)
		case f.rec != nil && !f.rec.Pending, f.ours(l):
			return nil
		}
		if err := l.store().keepPrograms(r, l.find().read); err != nil {
			return err
		}
		q, f, err := l.plan(r, Install)
		if err == nil {
			err = l.apply(r, q, f)
		}
		if err == nil {
			p = q
		}
		return err
	})
	return p, l.advise(Install, err)
}

// RemoveNow leaves out of a refusal what to do next: lem is gone then.
func (l *Link) RemoveNow() (*Plan, error) {
	var p *Plan
	err := l.store().locked(func(r *os.Root) error {
		q, f, err := l.plan(r, Remove)
		if err != nil {
			return err
		}
		if err = l.apply(r, q, f); err != nil {
			return err
		}
		p = q
		return l.store().forget(r)
	})
	return p, err
}

func (l *Link) RemoveFiles() error {
	return l.store().locked(func(r *os.Root) error {
		if err := l.store().clear(r); err != nil {
			return err
		}
		return l.store().forget(r)
	})
}

func (l *Link) Place() string {
	r, err := l.store().open()
	if err != nil {
		return ""
	}
	defer r.Close()
	if !l.store().there(r) {
		return ""
	}
	return l.look(r).link
}

func (l *Link) Refresh() (bool, error) {
	if !l.store().agreed() {
		return false, nil
	}
	done := false
	err := l.store().locked(func(r *os.Root) error {
		f, want := l.look(r), l.want()
		if f.rec == nil || !f.ours(l) || len(want) == 0 {
			return nil
		}
		if f.filesErr == nil && len(f.files) == 0 {
			return nil // deleted by the user, which a new yes undoes and nothing else
		}
		if f.filesErr == nil && digest(want) == digest(f.files) && digest(want) == f.rec.Tree {
			return nil
		}
		rec := *f.rec
		rec.Tree = digest(want)
		done = true
		if err := l.writeFiles(r, want); err != nil {
			return err
		}
		return l.store().writeRecord(r, &rec)
	})
	return done && err == nil, err
}

func (l *Link) writeFiles(r *os.Root, files []File) error {
	return l.store().writeFiles(r, files, func(name string) ([]byte, error) { return l.Plugin[name], nil })
}

// apply leaves either everything or, when a step fails, a state a removal clears: the record comes
// first and goes last, and the link is there only while the files are.
func (l *Link) apply(r *os.Root, p *Plan, f *linkFound) error {
	if beforeLink != nil {
		beforeLink()
	}
	if p.Action == Remove {
		if p.Link != "" {
			if err := l.unlink(f); err != nil {
				return err
			}
		}
		return l.clear(r, f.rec)
	}
	pending := *p.linked
	pending.Pending = true
	err := l.store().writeRecord(r, &pending)
	if err == nil {
		err = l.writeFiles(r, p.Files)
	}
	if err == nil && !f.spot.Taken {
		err = l.symlink(f)
	}
	if err == nil {
		return l.store().writeRecord(r, p.linked)
	}
	if f.rec == nil {
		return errors.Join(err, l.store().clear(r))
	}
	return err
}

// symlink makes the link, and never in the place of something: what came there since it was looked
// at stays.
func (l *Link) symlink(f *linkFound) (err error) {
	cannot := func(err error) error {
		return fail(CodeUnsafe, filepath.Dir(f.link)+" cannot be written", err)
	}
	r, missing, err := l.walk(f.spot.Base, f.spot.Below)
	if err != nil {
		return err
	}
	var made []string
	defer func() {
		_ = r.Close()
		if err != nil {
			for _, dir := range slices.Backward(made) {
				_ = unix.Rmdir(dir)
			}
		}
	}()
	if missing != f.spot.Makes {
		return ErrChanged
	}
	path := filepath.Join(append([]string{f.spot.Base}, f.spot.Below[:len(f.spot.Below)-missing]...)...)
	for _, name := range f.spot.Below[len(f.spot.Below)-missing:] {
		path = filepath.Join(path, name)
		if err := r.Mkdir(name, 0o700); err != nil {
			return cannot(err)
		}
		made = append(made, path)
		in, err := l.enter(r, name, path)
		if err != nil {
			return err
		}
		_ = r.Close()
		r = in
	}
	if err := r.Symlink(l.store().folder(), linkName); errors.Is(err, fs.ErrExist) {
		return ErrChanged
	} else if err != nil {
		return cannot(err)
	}
	return nil
}

func (l *Link) unlink(f *linkFound) error {
	r, missing, err := l.walk(f.spot.Base, f.spot.Below)
	if err != nil {
		return err
	}
	defer r.Close()
	if to, err := r.Readlink(linkName); missing > 0 || err != nil || to != l.store().folder() {
		return ErrChanged
	}
	if err := r.Remove(linkName); err != nil {
		return fail(CodeUnsafe, f.link+" cannot be removed", err)
	}
	return nil
}

// clear removes Lem's own part, and the folders Lem made for the link that nothing is in.
func (l *Link) clear(r *os.Root, rec *linkRecord) error {
	if err := l.store().clear(r); err != nil {
		return err
	}
	if rec == nil {
		return nil
	}
	for dir, i := filepath.Dir(rec.Link), 0; i < rec.Made; dir, i = filepath.Dir(dir), i+1 {
		if unix.Rmdir(dir) != nil {
			break
		}
	}
	return nil
}

// For tests: between a look and what goes by it, at the link and at each folder on the way.
var (
	beforeLink func()
	beforeOpen func(path string)
)
