// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package agentsetup puts Lem's plugin into the user's Claude Code, and takes it out again.
//
// It is two things: the plugin's files in Lem's own folder, and two entries in Claude's
// settings, one naming that folder as a marketplace and one switching the plugin on. Nothing
// else of Claude's is touched, its program and sign-in least of all.
//
// Nothing is written without a yes to exactly what will be: a Plan says it, and Apply takes
// the plan's digest back, works the plan out again and refuses when anything in it is no
// longer so. The yes is remembered in a record beside the files, with what was added, so that
// a newer engine may replace the files and a removal undoes that much and no more. Installing
// Lem where Claude Code is (AddNow) is such a yes, unless the user has taken the plugin out.
package agentsetup

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"sort"

	"golang.org/x/sys/unix"
)

const (
	marketplace = "lem"
	plugin      = "lem-agent@lem"

	keyMarkets = "extraKnownMarketplaces"
	// The same key by its other name. With both in one file Claude ignores this one.
	keyMarketsAlias = "additionalMarketplaces"
	keyPlugins      = "enabledPlugins"

	agentDir   = "agent"
	claudeDir  = "agent/claude"
	recordFile = "agent/claude.json"
	// That the user took the plugin out: installing Lem again does not bring it back.
	removedFile = "agent/claude.removed"

	recordSchema = 1
)

type State string

const (
	NoClaude     State = "no_claude"
	NotInstalled State = "not_installed"
	Installed    State = "installed"
	Outdated     State = "outdated" // the files are another engine's
	Broken       State = "broken"
)

// Why it is broken.
const (
	WhySettings = "settings" // Claude's settings cannot be read, or name only half of it
	WhyOff      = "off"      // switched off in Claude
	WhyFiles    = "files"    // the plugin's files are not as Lem wrote them
	WhyRecord   = "record"   // Lem does not know that it was agreed to
)

type Code string

const (
	CodeChanged         Code = "changed"
	CodeBusy            Code = "busy"
	CodeNoClaude        Code = "no_claude"
	CodeOldClaude       Code = "old_claude"
	CodeNotInstalled    Code = "not_installed"
	CodeSettingsInvalid Code = "settings_invalid"
	CodeSettingsUnsafe  Code = "settings_unsafe"
	CodeConflict        Code = "conflict"
	CodeFailed          Code = "failed"
)

// Error is a refusal: nothing was changed, but for CodeFailed, after which Look says what is so.
type Error struct {
	Code Code
	What string
	Err  error
}

func (e *Error) Error() string {
	if e.Err != nil {
		return e.What + ": " + e.Err.Error()
	}
	return e.What
}

func (e *Error) Unwrap() error { return e.Err }

func fail(c Code, what string, err error) error { return &Error{Code: c, What: what, Err: err} }

func CodeOf(err error) Code {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return CodeFailed
}

// ErrChanged refuses a yes to something other than what would be done.
var ErrChanged = fail(CodeChanged, "this is no longer what would be changed", nil)

type Setup struct {
	Lib       string   // Lem's own folder, the installer's
	Home      string   // the user's
	ConfigDir string   // Claude's: ~/.claude, or what CLAUDE_CONFIG_DIR names
	Programs  []string // where claude may be (Programs)
	Plugin    fs.FS    // the plugin this engine has, its marketplace.json's folder at the root
}

type Action string

const (
	Install Action = "install"
	Remove  Action = "remove"
)

// Change is one entry of Claude's settings: Old is what it is now, New what it will be, either
// left out for an entry that is not there.
type Change struct {
	Path []string        `json:"path"`
	Old  json.RawMessage `json:"old,omitempty"`
	New  json.RawMessage `json:"new,omitempty"`
}

type File struct {
	Name   string `json:"name"`
	Size   int    `json:"size"`
	SHA256 string `json:"sha256"`
}

// Plan is everything an action would change. It holds nothing else of the user's settings.
type Plan struct {
	Action   Action   `json:"action"`
	Settings string   `json:"settings"`         // the file
	Target   string   `json:"target,omitempty"` // where it leads, when it is a link
	Creates  bool     `json:"creates,omitempty"`
	Deletes  bool     `json:"deletes,omitempty"`
	Changes  []Change `json:"changes"`
	Folder   string   `json:"folder"` // the plugin's: written whole, or removed
	Files    []File   `json:"files"`
	Digest   string   `json:"digest"`

	at     *settings
	after  []byte // nil: the file goes
	record *record
}

type Status struct {
	State  State  `json:"state"`
	Why    string `json:"why,omitempty"`
	Claude string `json:"claude,omitempty"` // its version, when it can be told
}

type record struct {
	Schema   int    `json:"schema"`
	Settings string `json:"settings"`
	// What was not there before and goes again once empty.
	MadeFile    bool `json:"made_file"`
	MadeDir     bool `json:"made_dir"`
	MadeMarkets bool `json:"made_markets"`
	MadePlugins bool `json:"made_plugins"`
	// The plugin's files as written.
	Tree string `json:"tree"`
}

type source struct {
	Source struct {
		Source string `json:"source"`
		Path   string `json:"path"`
	} `json:"source"`
}

func (s *Setup) folder() string { return filepath.Join(s.Lib, filepath.FromSlash(claudeDir)) }

func (s *Setup) market() source {
	var m source
	m.Source.Source, m.Source.Path = "directory", s.folder()
	return m
}

func digest(v any) string {
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func shaOf(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// tree lists fsys, and refuses anything in it but files and folders.
func tree(fsys fs.FS, root string) ([]File, error) {
	files := []File{}
	err := fs.WalkDir(fsys, root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%s is not a regular file", p)
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			return err
		}
		name := p
		if root != "." {
			name = p[len(root)+1:]
		}
		files = append(files, File{Name: name, Size: len(b), SHA256: shaOf(b)})
		return nil
	})
	sort.Slice(files, func(i, j int) bool { return files[i].Name < files[j].Name })
	return files, err
}

// found is what there is now.
type found struct {
	rec      *record
	set      *settings
	setErr   error
	key      string // the marketplaces' key in use
	market   json.RawMessage
	enabled  json.RawMessage
	files    []File // on the disk, nil when there are none
	filesErr error
}

func (f *found) ours(s *Setup) bool { return s.isOurs(f.market) }

// isOurs goes by where a marketplace is and nothing else of its entry: Claude keeps its own
// settings beside that, such as whether it updates by itself.
func (s *Setup) isOurs(market json.RawMessage) bool {
	var m map[string]json.RawMessage
	var from map[string]any
	return json.Unmarshal(market, &m) == nil && json.Unmarshal(m["source"], &from) == nil &&
		reflect.DeepEqual(from, map[string]any{"source": "directory", "path": s.folder()})
}

func strictly(b []byte, v any) bool {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	return d.Decode(v) == nil
}

func (f *found) on() bool { return string(f.enabled) == "true" }

// The root keeps every path below inside Lem's folder, whatever links are in it.
func (s *Setup) open() (*os.Root, error) {
	r, err := os.OpenRoot(s.Lib)
	if err != nil {
		return nil, fail(CodeFailed, "Lem is not installed in "+s.Lib, err)
	}
	return r, nil
}

func (s *Setup) look(r *os.Root) *found {
	f := &found{}
	if b, err := r.ReadFile(recordFile); err == nil {
		rec := &record{}
		if strictly(b, rec) && rec.Schema == recordSchema && filepath.IsAbs(rec.Settings) {
			f.rec = rec
		}
	}
	if f.files, f.filesErr = tree(r.FS(), claudeDir); errors.Is(f.filesErr, fs.ErrNotExist) {
		f.files, f.filesErr = nil, nil
	}
	name := filepath.Join(s.ConfigDir, "settings.json")
	if f.rec != nil {
		name = f.rec.Settings // where it was agreed to, whatever this process's own setting
	}
	if f.set, f.setErr = readSettings(name); f.setErr != nil {
		return f
	}
	f.setErr = f.read()
	return f
}

func (f *found) read() error {
	body := f.body()
	bad := func() error {
		return fail(CodeSettingsInvalid, f.set.real+" is not JSON as Claude writes it, so Lem leaves it alone", nil)
	}
	_, there, ok := lookup(body, keyMarkets, "")
	if !ok {
		return bad()
	}
	f.key = keyMarkets
	if _, alias, ok := lookup(body, keyMarketsAlias, ""); !ok {
		return bad()
	} else if alias && !there {
		f.key = keyMarketsAlias
	}
	if f.market, _, ok = lookup(body, f.key, marketplace); !ok {
		return bad()
	}
	if f.enabled, _, ok = lookup(body, keyPlugins, plugin); !ok {
		return bad()
	}
	return nil
}

func (f *found) body() []byte {
	if f.set.none {
		return []byte("{}\n")
	}
	return f.set.body
}

func (s *Setup) Look() (Status, error) {
	st := Status{}
	c := findClaude(s.Programs)
	st.Claude = c.version
	r, err := s.open()
	if err != nil {
		return st, err
	}
	defer r.Close()
	f := s.look(r)
	st.State, st.Why = s.judge(f, c)
	return st, nil
}

func (s *Setup) judge(f *found, c claude) (State, string) {
	absent := NotInstalled
	if _, err := os.Stat(s.ConfigDir); err != nil && !c.found {
		absent = NoClaude
	}
	if f.setErr != nil {
		if f.rec == nil && absent == NoClaude {
			return NoClaude, ""
		}
		return Broken, WhySettings
	}
	ours := f.ours(s)
	switch {
	case !ours && f.enabled == nil, f.rec == nil && !ours:
		return absent, ""
	case ours && string(f.enabled) == "false":
		return Broken, WhyOff
	case !ours || !f.on():
		return Broken, WhySettings
	case f.rec == nil:
		return Broken, WhyRecord
	case f.filesErr != nil || len(f.files) == 0 || digest(f.files) != f.rec.Tree:
		return Broken, WhyFiles
	}
	if want, err := tree(s.Plugin, "."); err != nil || digest(want) != f.rec.Tree {
		return Outdated, ""
	}
	return Installed, ""
}

// Plan says what an action would change, and changes nothing.
func (s *Setup) Plan(a Action) (*Plan, error) {
	r, err := s.open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return s.plan(r, a)
}

func (s *Setup) plan(r *os.Root, a Action) (*Plan, error) {
	f := s.look(r)
	if f.setErr != nil {
		return nil, f.setErr
	}
	var p *Plan
	var err error
	switch a {
	case Install:
		p, err = s.planInstall(f)
	case Remove:
		p, err = s.planRemove(f)
	default:
		err = fail(CodeFailed, "no such action", nil)
	}
	if err != nil {
		return nil, err
	}
	p.Action, p.Settings, p.Folder, p.at = a, f.set.path, s.folder(), f.set
	if f.set.real != f.set.path {
		p.Target = f.set.real
	}
	if (p.Deletes || len(p.Changes) > 0) && f.set.mode&0o200 == 0 {
		// Replacing it would go past that: only its folder has to be writable.
		return nil, fail(CodeSettingsUnsafe, f.set.real+" is read-only", nil)
	}
	if !p.Deletes {
		if err := p.check(f.body()); err != nil {
			return nil, err
		}
	}
	p.Digest = digest(struct {
		Plan          *Plan
		Before, After string
		None          bool
		Mode          fs.FileMode
		Record        *record
	}{p, shaOf(f.set.body), shaOf(p.after), f.set.none, f.set.mode, p.record})
	return p, nil
}

// check holds the new text to what the plan says: the old text's values and the changes shown,
// nothing more. It is a net under the editing of the text.
func (p *Plan) check(before []byte) error {
	want, ok1 := values(before)
	got, ok2 := values(p.after)
	if !ok1 || !ok2 {
		return fail(CodeSettingsInvalid, "the changed settings would not be JSON", nil)
	}
	for _, c := range p.Changes {
		for _, m := range []map[string]any{want, got} {
			if in, ok := m[c.Path[0]].(map[string]any); ok {
				delete(in, c.Path[1])
			}
		}
	}
	for _, c := range p.Changes {
		for _, m := range []map[string]any{want, got} {
			if in, ok := m[c.Path[0]].(map[string]any); ok && len(in) == 0 {
				delete(m, c.Path[0])
			}
		}
	}
	if !reflect.DeepEqual(want, got) {
		return fail(CodeSettingsInvalid, "the settings cannot be changed without changing more than Lem's entries", nil)
	}
	for _, c := range p.Changes {
		now, _, _ := lookup(p.after, c.Path[0], c.Path[1])
		var a, b any
		if (now == nil) != (c.New == nil) || now != nil && (json.Unmarshal(now, &a) != nil || json.Unmarshal(c.New, &b) != nil || !reflect.DeepEqual(a, b)) {
			return fail(CodeSettingsInvalid, "the settings would not say what Lem means them to", nil)
		}
	}
	return nil
}

func values(b []byte) (m map[string]any, ok bool) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	return m, d.Decode(&m) == nil && m != nil
}

func (s *Setup) planInstall(f *found) (*Plan, error) {
	c := findClaude(s.Programs)
	if _, err := os.Stat(s.ConfigDir); err != nil && !c.found {
		return nil, fail(CodeNoClaude, "Claude Code was not found", nil)
	}
	if c.old {
		return nil, fail(CodeOldClaude, "Claude Code "+c.version+" is too old; "+minClaude+" or later is needed", nil)
	}
	files, err := tree(s.Plugin, ".")
	if err != nil || len(files) == 0 {
		return nil, fail(CodeFailed, "this engine has no plugin", err)
	}
	if f.market != nil && !f.ours(s) {
		return nil, fail(CodeConflict, "Claude's settings already have another marketplace called "+marketplace, nil)
	}
	if f.enabled != nil && !f.on() && string(f.enabled) != "false" {
		return nil, fail(CodeConflict, "Claude's settings have something else for "+plugin, nil)
	}
	p := &Plan{Files: files, Creates: f.set.none, Changes: []Change{}, after: f.body()}
	rec := record{Schema: recordSchema, Settings: f.set.path, Tree: digest(files)}
	if f.rec != nil {
		rec.MadeFile, rec.MadeDir, rec.MadeMarkets, rec.MadePlugins = f.rec.MadeFile, f.rec.MadeDir, f.rec.MadeMarkets, f.rec.MadePlugins
	}
	if f.set.none {
		rec.MadeFile = true
		if _, err := os.Lstat(filepath.Dir(f.set.path)); errors.Is(err, fs.ErrNotExist) {
			rec.MadeDir = true
		}
	}
	for _, e := range []struct {
		outer, key string
		old        json.RawMessage
		there      bool
		v          any
		made       *bool
	}{
		{f.key, marketplace, f.market, f.market != nil, s.market(), &rec.MadeMarkets},
		{keyPlugins, plugin, f.enabled, f.on(), true, &rec.MadePlugins},
	} {
		if e.there {
			continue
		}
		out, made, ok := set(p.after, e.outer, e.key, e.v)
		if !ok {
			return nil, fail(CodeSettingsInvalid, f.set.real+" cannot be changed safely", nil)
		}
		p.after, *e.made = out, *e.made || made
		p.Changes = append(p.Changes, Change{Path: []string{e.outer, e.key}, Old: e.old, New: json.RawMessage(encode(e.v, "", "", ""))})
	}
	p.record = &rec
	return p, nil
}

func (s *Setup) planRemove(f *found) (*Plan, error) {
	// Under either name: Claude reads one, and which one may have changed since.
	market, _, ok1 := lookup(f.body(), keyMarkets, marketplace)
	alias, _, ok2 := lookup(f.body(), keyMarketsAlias, marketplace)
	if !ok1 || !ok2 {
		return nil, fail(CodeSettingsInvalid, f.set.real+" cannot be changed safely", nil)
	}
	ours := s.isOurs(market) || s.isOurs(alias)
	// Switched on by Lem, or from a marketplace that is Lem's: otherwise it is not Lem's entry.
	enabled := f.enabled != nil && (ours || f.rec != nil)
	if !ours && !enabled && f.rec == nil && f.files == nil && f.filesErr == nil {
		return nil, fail(CodeNotInstalled, "it is not installed", nil)
	}
	p := &Plan{Files: f.files, Changes: []Change{}, after: f.body()}
	if p.Files == nil {
		p.Files = []File{}
	}
	rec := record{}
	if f.rec != nil {
		rec = *f.rec
	}
	for _, e := range []struct {
		outer, key string
		old        json.RawMessage
		ours, made bool
	}{
		{keyPlugins, plugin, f.enabled, enabled, rec.MadePlugins},
		{keyMarkets, marketplace, market, s.isOurs(market), rec.MadeMarkets},
		{keyMarketsAlias, marketplace, alias, s.isOurs(alias), false}, // Lem never makes that one
	} {
		if !e.ours {
			continue
		}
		out, ok := unset(p.after, e.outer, e.key, e.made)
		if !ok {
			return nil, fail(CodeSettingsInvalid, f.set.real+" cannot be changed safely", nil)
		}
		p.after = out
		p.Changes = append(p.Changes, Change{Path: []string{e.outer, e.key}, Old: e.old})
	}
	if v, ok := values(p.after); ok && len(v) == 0 && rec.MadeFile && !f.set.none {
		p.Deletes, p.after = true, nil
	}
	return p, nil
}

// Apply does what Plan said, for the digest it gave and nothing else. A removal is remembered,
// so that installing Lem again leaves the plugin out; adding it again forgets that.
func (s *Setup) Apply(a Action, agreed string) error {
	return s.locked(func(r *os.Root) error {
		p, err := s.plan(r, a)
		if err != nil {
			return err
		}
		if agreed == "" || agreed != p.Digest {
			return ErrChanged
		}
		if err := s.apply(r, p); err != nil {
			return err
		}
		if a == Install {
			return forget(r)
		}
		if err := put(r, removedFile, nil); err != nil {
			return fail(CodeFailed, "Lem's record cannot be written", err)
		}
		return nil
	})
}

// forget drops the record that the user took the plugin out.
func forget(r *os.Root) error {
	if err := r.Remove(removedFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fail(CodeFailed, "Lem's record cannot be removed", err)
	}
	return nil
}

// AddNow adds the plugin for someone installing Lem on a machine with Claude Code, for whom
// running the installer is the yes: the same plan as the dashboard's, recorded the same way.
// It adds nothing, and says nothing, where Claude Code is not, where the user took the plugin
// out or once agreed to it (an update's to refresh, the dashboard's to repair), or where
// Claude's settings already name lem-agent, which is theirs. It refuses where Claude Code's
// version cannot be told, as it could be too old to load the plugin. A plan of nil is nothing
// done.
func (s *Setup) AddNow() (*Plan, error) {
	var p *Plan
	err := s.locked(func(r *os.Root) error {
		if _, err := r.Lstat(removedFile); err == nil {
			return nil
		}
		c := findClaude(s.Programs)
		if _, err := os.Stat(s.ConfigDir); err != nil && !c.found {
			return nil
		}
		f := s.look(r)
		if f.rec != nil || f.setErr == nil && (f.ours(s) || f.enabled != nil) {
			return nil
		}
		if c.version == "" {
			// Unasked, only where it is known to load: the dashboard shows what it can and asks.
			return fail(CodeOldClaude, "Claude Code's version cannot be told, and "+minClaude+" or later is needed", nil)
		}
		q, err := s.plan(r, Install)
		if err == nil {
			err = s.apply(r, q)
		}
		if err == nil {
			p = q
		}
		return err
	})
	return p, err
}

// RemoveNow takes it out for an uninstall, which leaves nothing of Lem's, the record of an
// earlier removal included.
func (s *Setup) RemoveNow() (*Plan, error) {
	var p *Plan
	err := s.locked(func(r *os.Root) (err error) {
		if p, err = s.plan(r, Remove); err != nil {
			return err
		}
		if err = s.apply(r, p); err != nil {
			return err
		}
		return forget(r)
	})
	return p, err
}

// SettingsFile is the file of Claude's that a removal would change, and empty when nothing of
// the plugin is in Lem's own folder, as it is from the yes on: a removal's record is not.
func (s *Setup) SettingsFile() string {
	r, err := s.open()
	if err != nil {
		return ""
	}
	defer r.Close()
	_, rerr := r.Lstat(recordFile)
	if _, err := r.Lstat(claudeDir); err != nil && rerr != nil {
		return ""
	}
	if f := s.look(r); f.rec != nil {
		return f.rec.Settings
	}
	return filepath.Join(s.ConfigDir, "settings.json")
}

// RemoveFiles removes Lem's own part and leaves Claude's settings, for an uninstall that could
// not change them or found nothing in them to change.
func (s *Setup) RemoveFiles() error {
	return s.locked(func(r *os.Root) error {
		if err := s.clear(r, false); err != nil {
			return err
		}
		return forget(r)
	})
}

// Refresh replaces the plugin's files with this engine's where the user agreed to the plugin
// and it is still on in their settings, which are not written. It never installs.
func (s *Setup) Refresh() (bool, error) {
	if _, err := os.Lstat(filepath.Join(s.Lib, filepath.FromSlash(recordFile))); err != nil {
		return false, nil // never agreed to: not even the lock's folder is made
	}
	done := false
	err := s.locked(func(r *os.Root) error {
		f := s.look(r)
		if f.rec == nil || f.setErr != nil || !f.ours(s) || !f.on() {
			return nil
		}
		if f.filesErr == nil && len(f.files) == 0 {
			return nil // deleted by the user, which a new yes undoes and nothing else
		}
		want, err := tree(s.Plugin, ".")
		if err != nil || len(want) == 0 {
			return err
		}
		if f.filesErr == nil && digest(want) == digest(f.files) && digest(want) == f.rec.Tree {
			return nil
		}
		rec := *f.rec
		rec.Tree = digest(want)
		done = true
		if err := s.writeFiles(r, want); err != nil {
			return err
		}
		return writeRecord(r, &rec)
	})
	return done && err == nil, err
}

func (s *Setup) locked(do func(*os.Root) error) error {
	r, err := s.open()
	if err != nil {
		return err
	}
	defer r.Close()
	if err := r.MkdirAll(agentDir, 0o700); err != nil {
		return fail(CodeFailed, "Lem's folder cannot be written", err)
	}
	d, err := r.Open(agentDir)
	if err != nil {
		return fail(CodeFailed, "Lem's folder cannot be read", err)
	}
	defer d.Close()
	if err := unix.Flock(int(d.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return fail(CodeBusy, "another change to it is under way", err)
	}
	err = do(r)
	_ = r.Remove(agentDir) // only when nothing is in it
	return err
}

// apply leaves either everything or, when a step fails, a state a removal clears: the record
// comes first and goes last, and Claude is told of the files only once they are there.
func (s *Setup) apply(r *os.Root, p *Plan) error {
	changed := p.Deletes || !bytes.Equal(p.after, p.at.body) && len(p.Changes) > 0
	if p.Action == Remove {
		if changed {
			if err := p.at.replace(p.after); err != nil {
				return err
			}
		}
		return s.clear(r, p.Deletes)
	}
	old, _ := r.ReadFile(recordFile)
	if p.record.MadeDir {
		if err := os.Mkdir(filepath.Dir(p.at.path), 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
			return fail(CodeSettingsUnsafe, "Claude's folder cannot be made", err)
		}
	}
	err := writeRecord(r, p.record)
	if err == nil {
		err = s.writeFiles(r, p.Files)
	}
	if err == nil && changed {
		err = p.at.replace(p.after)
	}
	if err != nil && old == nil {
		if cerr := s.clear(r, p.record.MadeDir); cerr != nil {
			return errors.Join(err, cerr)
		}
	}
	return err
}

func (s *Setup) clear(r *os.Root, dir bool) error {
	b, _ := r.ReadFile(recordFile)
	if err := r.RemoveAll(claudeDir); err != nil {
		return fail(CodeFailed, s.folder()+" cannot be removed", err)
	}
	if err := r.Remove(recordFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fail(CodeFailed, "Lem's record cannot be removed", err)
	}
	var rec record
	if dir && strictly(b, &rec) && rec.MadeDir {
		_ = os.Remove(filepath.Dir(rec.Settings)) // only when nothing is in it
	}
	return nil
}

func put(r *os.Root, name string, b []byte) error {
	tmp := path.Join(path.Dir(name), ".lem-tmp")
	if err := r.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, err := r.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = r.Rename(tmp, name)
	}
	if err != nil {
		_ = r.Remove(tmp)
	}
	return err
}

func writeRecord(r *os.Root, rec *record) error {
	b, _ := json.Marshal(rec)
	if err := put(r, recordFile, append(b, '\n')); err != nil {
		return fail(CodeFailed, "Lem's record cannot be written", err)
	}
	return nil
}

// writeFiles makes the plugin's folder exactly this engine's files. Each is replaced whole and
// what is no longer part of it goes last, so a session that starts meanwhile finds a plugin.
func (s *Setup) writeFiles(r *os.Root, files []File) error {
	bad := func(err error) error { return fail(CodeFailed, s.folder()+" cannot be written", err) }
	if have, err := tree(r.FS(), claudeDir); err != nil && !errors.Is(err, fs.ErrNotExist) {
		// Something in it is not a file or folder, so not Lem's: made anew.
		if err := r.RemoveAll(claudeDir); err != nil {
			return bad(err)
		}
	} else if err == nil {
		keep := map[string]bool{}
		for _, f := range files {
			keep[f.Name] = true
		}
		defer func() {
			for _, f := range have {
				if !keep[f.Name] {
					_ = r.Remove(path.Join(claudeDir, f.Name))
				}
			}
		}()
	}
	for _, f := range files {
		b, err := fs.ReadFile(s.Plugin, f.Name)
		if err != nil {
			return bad(err)
		}
		name := path.Join(claudeDir, f.Name)
		if err := r.MkdirAll(path.Dir(name), 0o700); err != nil {
			return bad(err)
		}
		if err := put(r, name, b); err != nil {
			return bad(err)
		}
	}
	return nil
}
