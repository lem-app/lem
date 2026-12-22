// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

// Releases from before lem-release v3 kept Lem's terminals in tmux, or at least shipped its unit:
// lem-tmux.service (macOS: gg.lem.tmux.plist) and tmux.conf, and an engine unit that names tmux. This
// installer places none of that for a newer version. It still renders and places such a version's own
// units when it rolls back to it, and once a newer engine is healthy it retires the old terminal server:
// stopped, disabled and its files removed. That ends the shells still open in it, which Lem cannot reach
// after the update anyway.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	unitTmux  = "lem-tmux.service"
	plistTmux = "gg.lem.tmux.plist"
	tmuxConf  = "tmux.conf"
	tmuxSock  = "tmux.sock"
	// Made by an engine from before the holder, for program copies, so in no record.
	copyFIFODir = "copy"
	// The engine's unit in a release from before v0.1.4, which a v0.2 machine can still hold as the
	// version before its own.
	agentUnit  = "lem-agent.service"
	agentPlist = "gg.lem.agent.plist"
	// The grammar of the first release without the tmux unit.
	noTmuxGrammar = 3
)

func (l Layout) tmuxUnit() string {
	if l.darwin() {
		return plistTmux
	}
	return unitTmux
}

// macOS: the old server's socket, in the library's run directory.
func (l Layout) TmuxSock() string { return filepath.Join(l.RunDir(), tmuxSock) }

var (
	tmuxTemplateNames       = []string{unitTmux, unitEngine, tmuxConf}
	darwinTmuxTemplateNames = []string{plistTmux, plistEngine, tmuxConf}
)

// Every name a version directory's units/ may hold, old ones included: what removing one looks for.
func (l Layout) allTemplateNames() []string {
	if l.darwin() {
		return append(slices.Clone(darwinTmuxTemplateNames), agentPlist)
	}
	return append(slices.Clone(tmuxTemplateNames), agentUnit)
}

// A version whose stored manifest is from before v3: its units name tmux.
func (s *session) tmuxVersion(v string) bool {
	m, _, err := s.storedRelease(v)
	return err == nil && m.Grammar < noTmuxGrammar
}

func (s *session) templateNames(v string) []string {
	switch {
	case s.tmuxVersion(v) && s.in.Layout.darwin():
		return darwinTmuxTemplateNames
	case s.tmuxVersion(v):
		return tmuxTemplateNames
	case s.in.Layout.darwin():
		return []string{plistEngine}
	}
	return []string{unitEngine}
}

// tmuxFor is the tmux a version's units are rendered with: "" for a version that names none, resolved
// once per run for one that does.
func (s *session) tmuxFor(v string) (string, error) {
	if !s.tmuxVersion(v) {
		return "", nil
	}
	if s.tmux == "" {
		p, err := s.in.findTmux(s.ctx)
		if err != nil {
			return "", err
		}
		s.tmux = p
	}
	return s.tmux, nil
}

// Refused before anything changes: an update from a version that names tmux rolls back to it when the
// new engine is not healthy, and that rollback needs tmux to render the old units.
func (s *session) tmuxForRollback(v, what string) error {
	if _, err := s.tmuxFor(v); err != nil {
		return refuse(ErrTmux, fmt.Sprintf("version %s keeps Lem's terminals in tmux, and %s needs it: %s", v, what, reasonOf(err)),
			s.in.packageHint("tmux")+"; nothing was changed")
	}
	return nil
}

func (s *session) tmuxUnitPlaced() bool {
	_, err := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), s.in.Layout.tmuxUnit()))
	return err == nil
}

// The installer removes only what it wrote: a unit file changed since is the person's to retire.
func (s *session) tmuxUnitOurs() bool {
	d, err := openDir(s.in.Layout.UnitDir())
	if err != nil {
		return false
	}
	defer d.close()
	b, ok, err := d.readFile(s.in.Layout.tmuxUnit(), maxFile)
	return err == nil && ok && s.rec.hasHash(d.join(s.in.Layout.tmuxUnit()), sum(b))
}

func (l Layout) tmuxStopCommand() string {
	if l.darwin() {
		return "launchctl bootout gui/$(id -u)/" + strings.TrimSuffix(plistTmux, ".plist")
	}
	return "systemctl --user disable --now " + unitTmux
}

// Said before an update or an install begins, before an interrupted one is finished, so that nobody
// learns it from shells that ended.
func (s *session) tmuxNotice() {
	if !s.tmuxUnitPlaced() || s.tmuxNoticeSaid {
		return
	}
	s.tmuxNoticeSaid = true
	l := s.in.Layout
	if !s.tmuxUnitOurs() {
		s.in.say("%s is the terminal server (tmux) of the Lem from before the terminal holder, and its unit file changed since lem install wrote it, so it is left as it is: "+
			"Lem no longer uses it. When the shells in it are done, stop it (%s) and remove %s.", l.tmuxUnit(), l.tmuxStopCommand(), filepath.Join(l.UnitDir(), l.tmuxUnit()))
		return
	}
	s.in.say("%s is the terminal server (tmux) of the Lem from before the terminal holder. Once the new engine is healthy it is stopped, disabled and removed, "+
		"which ends the shells still open in it: Lem cannot reach them after this update anyway. Terminals made from now on live in the terminal holder.",
		l.tmuxUnit())
}

// retireTmux stops, disables and removes the old terminal server once version v's engine is healthy;
// healthy says the caller has just checked. Run from inside that server, it would end this run with it,
// so it is left for a run from a terminal of the holder.
func (s *session) retireTmux(v string, healthy bool) error {
	in, l := s.in, s.in.Layout
	// A version whose engine keeps its terminals in tmux needs its server, whoever asks: an interrupted
	// update to one, finished by this installer, is such a version.
	if !s.tmuxUnitOurs() || s.tmuxVersion(v) {
		return nil
	}
	if in.insideTmux(s.ctx) {
		in.say("This command runs in a terminal of the old terminal server (%s), so it was left running: stopping it would end this run too. "+
			"Open a terminal in Lem and run lem update there: that retires it, ending the shells still open in it.", l.tmuxUnit())
		return nil
	}
	if !healthy {
		if err := s.health(v, false); err != nil {
			in.say("%s was left running: version %s is not healthy (%s). The next lem install or lem update retires it once it is.", l.tmuxUnit(), v, reasonOf(err))
			return nil
		}
	}
	in.say("Retiring %s, the old terminal server: stopping and disabling it and removing its files.", l.tmuxUnit())
	if err := in.Systemd.DisableNow(s.ctx, l.tmuxUnit()); err != nil {
		return fmt.Errorf("install: stopping %s: %w", l.tmuxUnit(), err)
	}
	if err := in.step("tmux stopped"); err != nil {
		return err
	}
	for _, f := range []struct{ dir, name string }{{l.UnitDir(), l.tmuxUnit()}, {l.ConfDir(), tmuxConf}} {
		d, err := openDir(f.dir)
		if err != nil {
			continue
		}
		_, err = s.removeOurs(d, f.name)
		d.close()
		if err != nil {
			return err
		}
	}
	if err := s.removeTmuxRun(); err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return err
	}
	return in.step("tmux retired")
}

// macOS: what the old server and its engine left in the run directory, which no record holds: the socket,
// only if it is one, and the copy FIFOs by their exact names. On Linux the user manager removes the
// socket's RuntimeDirectory when the unit stops.
func (s *session) removeTmuxRun() error {
	if !s.in.Layout.darwin() {
		return nil
	}
	rd, err := s.lib.sub(runDir)
	if err != nil {
		return nil
	}
	defer rd.close()
	if st, ok, _ := rd.lstat(tmuxSock); ok && st.Mode&unix.S_IFMT == unix.S_IFSOCK {
		if err := rd.unlink(tmuxSock); err != nil {
			return err
		}
	}
	return s.removeCopyFIFOs(rd)
}

// insideTmux: this process runs in the old terminal server, which stopping it would end.
func (in *Installer) insideTmux(ctx context.Context) bool {
	if !in.Layout.darwin() {
		return in.inUnits(unitTmux)
	}
	a, ok := in.Host.(Ancestry)
	if ok && a.Detached() {
		return false
	}
	if sock, _, found := strings.Cut(in.Env["TMUX"], ","); found && filepath.Clean(sock) == in.Layout.TmuxSock() {
		return true
	}
	if !ok {
		return false
	}
	st, err := in.Systemd.Show(ctx, plistTmux)
	if err != nil {
		return true
	}
	if st.MainPID <= 1 {
		return false
	}
	pids, err := a.Ancestors()
	return err != nil || slices.Contains(pids, st.MainPID)
}

var tmuxVersionRE = regexp.MustCompile(`([0-9]+)\.([0-9]+)`)

// Checked by running the resolved path, the one the units use.
func (in *Installer) findTmux(ctx context.Context) (string, error) {
	hint := in.packageHint("tmux")
	p := lookPath("tmux", in.Env["PATH"])
	if p == "" {
		return "", refuse(ErrTmux, "tmux is not installed", hint)
	}
	out, _, code, err := in.Runner.Run(ctx, []string{p, "-V"})
	if err != nil || code != 0 {
		return "", refuse(ErrTmux, fmt.Sprintf("%s -V failed", p), hint)
	}
	m := tmuxVersionRE.FindStringSubmatch(string(out))
	if m == nil {
		return "", refuse(ErrTmux, fmt.Sprintf("%s -V printed %q, not a version", p, strings.TrimSpace(string(out))), hint)
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	if major < 3 || (major == 3 && minor < 2) {
		return "", refuse(ErrTmux, fmt.Sprintf("%s is tmux %s.%s; it needs 3.2 or later", p, m[1], m[2]), hint)
	}
	return p, nil
}
