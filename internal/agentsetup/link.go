// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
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
}

type linkRecord struct {
	Schema int    `json:"schema"`
	Link   string `json:"link"`
	// How many of the folders the link is in were not there before, and go again once empty.
	Made int `json:"made"`
	// The plugin's files as written.
	Tree string `json:"tree"`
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
}

func (l *Link) find() linkProgram {
	var p linkProgram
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
	p.program = find(safe, l.min, l.packages...)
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
	again := "; lem plugin add " + l.id + " puts that right"
	broken := func(why, note string) (Status, error) {
		st.State, st.Why, st.Note = Broken, why, note
		return st, nil
	}
	switch {
	case !f.ours(l) && f.rec != nil && f.spotErr != nil:
		return broken(WhyFolder, l.advise(Install, f.spotErr).Error())
	case !f.ours(l):
		if !l.here(p) {
			st.State = NoAgent
			return st, nil
		}
		st.State = NotInstalled
		if _, err := l.planInstall(f, p); err != nil {
			st.Why, st.Note = string(CodeOf(err)), l.advise(Install, err).Error()
		}
		return st, nil
	case f.rec == nil:
		return broken(WhyRecord, "it is there, and Lem has no record of adding it"+again)
	case f.filesErr != nil || len(f.files) == 0 || digest(f.files) != f.rec.Tree:
		return broken(WhyFiles, "its files are missing or were changed"+again)
	case p.old:
		return broken(WhyOld, l.tooOld(p)+"; update "+l.name)
	case digest(l.want()) != f.rec.Tree:
		st.State = Outdated
		return st, nil
	}
	st.State = Installed
	if p.found && p.version == "" {
		st.Note = "it works from " + l.name + " " + l.min + " on, and which version is here cannot be told"
	}
	return st, nil
}

func (l *Link) Here() bool { return l.here(l.find()) }

// here goes by the agent's program, or the folder it made when it ran.
func (l *Link) here(p linkProgram) bool {
	_, err := os.Stat(l.ConfigDir)
	return p.found || p.shared != "" || err == nil
}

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
	case !l.here(p):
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
		if err := l.apply(r, p, f); err != nil {
			return err
		}
		if a == Install {
			return l.store().forget(r)
		}
		return l.store().tookOut(r)
	}))
}

// AddNow adds it for someone installing Lem on a machine with the agent. It adds nothing, and says
// nothing, where the agent's program is not, or where the user took the plugin out or once agreed
// to it. One whose version cannot be told gets it: on one too old the plugin itself does nothing.
func (l *Link) AddNow() (*Plan, error) {
	var p *Plan
	err := l.store().locked(func(r *os.Root) error {
		if l.store().wasTakenOut(r) {
			return nil
		}
		if at := l.find(); !at.found && at.shared == "" {
			return nil
		}
		if f := l.look(r); f.rec != nil || f.ours(l) {
			return nil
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
	err := l.store().writeRecord(r, p.linked)
	if err == nil {
		err = l.writeFiles(r, p.Files)
	}
	if err == nil && !f.spot.Taken {
		err = l.symlink(f)
	}
	if err != nil && f.rec == nil {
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
