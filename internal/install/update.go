// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/lem-app/lem/internal/release"
)

type UpdateOptions struct {
	From               string
	Version            string
	Check              bool
	Rollback           bool
	AllowDowngrade     bool
	AcceptFormatChange bool
}

type updateFlags struct {
	allowDowngrade, acceptFormat, force bool
	ca                                  []byte
}

func (in *Installer) Update(ctx context.Context, opt UpdateOptions) error {
	if opt.Rollback {
		return in.rollbackCmd(ctx)
	}
	if opt.From == "" {
		// Preflight and the lock before the fetch: no download for a machine preflight refuses, and
		// no other run's cleanStaging can remove this staging directory while it downloads.
		f, err := in.preflightNew(ctx, "")
		if err != nil {
			return err
		}
		s, err := in.open(ctx, false, false)
		if err != nil {
			return err
		}
		defer s.close()
		dir, cleanup, err := in.fetch(ctx, opt.Version, opt.Check)
		if err != nil {
			if opt.Version == "" && s.olderTmuxLatest(err) {
				return nil
			}
			return err
		}
		defer cleanup() // before the lock is released (defers run in reverse)
		opt.From = dir
		rel, err := release.ReadDir(in.Keys, opt.From)
		if err != nil {
			return err
		}
		if opt.Check {
			return in.check(rel)
		}
		return s.finishFromDir(rel, opt, f)
	}
	if !filepath.IsAbs(opt.From) {
		return refuse(ErrLayout, "the release directory must be an absolute path: "+opt.From, "")
	}
	rel, err := release.ReadDir(in.Keys, opt.From)
	if err != nil {
		return err
	}
	if want := strings.TrimPrefix(opt.Version, "v"); want != "" && want != rel.Manifest.Version.String() {
		return refuse(ErrLayout, fmt.Sprintf("%s holds release %s, not %s", opt.From, rel.Manifest.Version, want), "")
	}
	if opt.Check {
		return in.check(rel)
	}
	f, err := in.preflightNew(ctx, "")
	if err != nil {
		return err
	}
	s, err := in.open(ctx, false, false)
	if err != nil {
		return err
	}
	defer s.close()
	return s.finishFromDir(rel, opt, f)
}

func (s *session) finishFromDir(rel *release.Release, opt UpdateOptions, f *facts) error {
	if err := s.legacyCheck(); err != nil {
		return err
	}
	if err := s.cleanStaging(opt.From); err != nil {
		return err
	}
	s.tmuxNotice()
	if err := s.resume(f); err != nil {
		return err
	}
	return s.update(rel, opt.From, f, updateFlags{allowDowngrade: opt.AllowDowngrade, acceptFormat: opt.AcceptFormatChange})
}

func (in *Installer) check(rel *release.Release) error {
	cur := ""
	if d, err := openDir(in.Layout.Lib()); err == nil {
		cur, _, _ = d.readlink(currentLink)
		d.close()
	}
	in.say("release %s (%s) in the given directory; installed: %s", rel.Manifest.Version, rel.Manifest.Date, orNone(cur))
	if v, err := release.ParseVersion(cur); err == nil && rel.Manifest.Version.Compare(v) > 0 {
		in.say("an update is available: lem update")
	}
	return nil
}

// The latest stable release can be a v2 one, which this lem does not install, while the machine runs
// a candidate newer than it: there is nothing to install, and nothing failed. Only a signed v2
// manifest whose trusted comment names its version says so. Never on a stable version: the latest is
// then at least that one, and an older v2 release in its place is an old one served again.
func (s *session) olderTmuxLatest(err error) bool {
	var old *release.TmuxReleaseError
	if !errors.As(err, &old) || old.Manifest.Version.RC != 0 {
		return false
	}
	cur, lerr := s.versionLink(currentLink)
	if lerr != nil {
		return false
	}
	v, perr := release.ParseVersion(cur)
	if perr != nil || v.RC == 0 || old.Manifest.Version.Compare(v) >= 0 {
		return false
	}
	s.in.say("the latest release, %s (%s), is older than this machine's version, so there is nothing to install; installed: %s",
		old.Manifest.Version, old.Manifest.Date, cur)
	return true
}

func orNone(s string) string {
	if s == "" {
		return "none"
	}
	return s
}

// A file counts as present when it exists, cannot be read, or the machine is enrolled: an
// enrolled engine writes every file inside the health window, before the rollback's floor reads it.
func (in *Installer) formatChanges(old, new *release.Manifest) []string {
	_, enrolled, err := in.diskSchema("enrollment.json")
	enrolled = enrolled || err != nil
	var out []string
	for _, k := range stateKinds {
		if _, present, err := in.diskSchema(k.file); err == nil && !present && (k.optional || !enrolled) {
			continue
		}
		a, aok := old.Schema(k.kind)
		b, bok := new.Schema(k.kind)
		if aok != bok || a != b {
			out = append(out, fmt.Sprintf("%s %d -> %d", k.kind, a, b))
		}
	}
	return out
}

func (s *session) update(rel *release.Release, from string, f *facts, fl updateFlags) error {
	in := s.in
	cur, err := s.versionLink(currentLink)
	if err != nil {
		return err
	}
	if cur == "" {
		return refuse(ErrNotInstalled, "lem is not installed (no current version)", "install it with lem install --from DIR")
	}
	v := rel.Manifest.Version.String()
	curMan, curRaw, err := s.storedRelease(cur)
	if err != nil {
		return err
	}
	downgrade := false
	switch c := rel.Manifest.Version.Compare(curMan.Version); {
	case c == 0 && sum(curRaw) == sum(rel.Raw):
		in.say("version %s is already installed", v)
		if in.revokedOnDisk() {
			in.say("%s %s", removedWhat, ReconnectHow(v, "", ""))
		}
		if err := s.clearSettledLegacyResult(); err != nil {
			return err
		}
		return s.retireTmux(v, false)
	case c == 0:
		return refuse(ErrSameVersion, fmt.Sprintf("version %s is installed, and this release %s has different contents", cur, v),
			"this is not the release that was installed; check where it came from")
	case c < 0:
		if !fl.allowDowngrade {
			return refuse(ErrDowngrade, fmt.Sprintf("release %s is older than the installed %s; refused", v, cur),
				"to go back on purpose, run lem update --rollback, or pass --allow-downgrade from a terminal")
		}
		if !in.Prompt.Interactive() {
			return refuse(ErrDowngrade, "--allow-downgrade needs an interactive yes", "run it from a terminal")
		}
		// An older release that cannot read the files on disk would run degraded: not offered.
		if err := s.readsDisk(ErrDowngrade, rel.Manifest, "the downgrade"); err != nil {
			return err
		}
		ok, err := in.Prompt.Confirm(fmt.Sprintf("Downgrade from %s to the older %s?", cur, v))
		if err != nil {
			return err
		}
		if !ok {
			return refuse(ErrNotConfirmed, "downgrade not confirmed; nothing changed", "")
		}
		downgrade = true
	}
	// A removed machine's files are set aside, not read by the new version.
	if ch := in.formatChanges(curMan, rel.Manifest); len(ch) > 0 && !s.reconnect {
		in.say("This update changes a persisted format (%s) and cannot be rolled back automatically; if this machine is reachable only through Lem, make sure you have another way in.", strings.Join(ch, ", "))
		if !fl.acceptFormat {
			if !in.Prompt.Interactive() {
				return refuse(ErrFormatChange, "refused: the update changes a persisted format, and this run is not interactive",
					"rerun with --accept-format-change, or from a terminal")
			}
			ok, err := in.Prompt.Confirm("Update anyway?")
			if err != nil {
				return err
			}
			if !ok {
				return refuse(ErrNotConfirmed, "format change not accepted; nothing changed", "")
			}
		}
	}
	if err := s.tmuxForRollback(cur, "the rollback a failed update makes"); err != nil {
		return err
	}
	engine, err := in.Systemd.Show(s.ctx, in.Layout.engineUnit())
	if err != nil {
		return err
	}
	oldConnected, engineOff := in.connected(engine), s.engineOff(engine)
	if s.legacyPresent() {
		// The running engine is the old unit: its connection is the one the new engine must match.
		old, err := in.Systemd.Show(s.ctx, in.Layout.legacyEngineUnit())
		if err != nil {
			return err
		}
		oldConnected, engineOff = in.connected(old), s.legacyOff(old)
	}
	if downgrade && !s.legacyPresent() && engine.ActiveState == "active" {
		// The running engine may have written a share since the check: stop it so nothing writes,
		// and read the disk again.
		unit := in.Layout.engineUnit()
		if err := in.Systemd.Stop(s.ctx, unit); err != nil {
			return fmt.Errorf("install: stopping %s for the downgrade: %w", unit, err)
		}
		if err := s.readsDisk(ErrDowngrade, rel.Manifest, "the downgrade"); err != nil {
			_ = in.Systemd.ResetFailed(s.ctx, unit)
			s.engineStarting()
			if serr := in.Systemd.Start(s.ctx, unit); serr != nil {
				return fmt.Errorf("%w; starting %s again failed: %v", err, unit, serr)
			}
			return err
		}
	}
	st, err := s.stage(rel, from)
	if err != nil {
		return err
	}
	err = s.buildVersion(rel, st)
	if err == nil {
		err = s.verifyUnits(st, v)
	}
	st.remove()
	if err != nil {
		prev, _ := s.versionLink(previousLink)
		if !errors.Is(err, ErrSameVersion) && v != prev && !s.rec.failed(v) {
			_ = s.removeVersion(v)
		}
		return err
	}
	if err := s.putCA(fl.ca); err != nil {
		return err
	}
	prevBefore, err := s.versionLink(previousLink)
	if err != nil {
		return err
	}
	s.rec.Pending = &pending{Op: "update", From: cur, To: v, PrevBefore: prevBefore, Step: stepSwitching, OldConnected: oldConnected, EngineOff: engineOff}
	if err := s.save(); err != nil {
		return err
	}
	if err := in.step("pending"); err != nil {
		return err
	}
	if _, err := s.link(s.lib, previousLink, cur, nil); err != nil {
		return err
	}
	if _, err := s.link(s.lib, currentLink, v, nil); err != nil {
		return err
	}
	s.rec.Pending.Step = stepSwitched
	if err := s.save(); err != nil {
		return err
	}
	if err := in.step("switched"); err != nil {
		return err
	}
	return s.finishUpdate(f, fl.force)
}

func (s *session) finishUpdate(f *facts, force bool) error {
	in := s.in
	p := s.rec.Pending
	if _, err := s.placeUnits(p.To, p.From, force); err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return err
	}
	if err := in.step("placed"); err != nil {
		return err
	}
	// A run killed after stopping the old unit left a record in Lib that retireLegacy reads.
	legacyOn, _, err := s.retireLegacy()
	if err != nil {
		return err
	}
	// Placed and not started, it would read as turned off in Login Items.
	if legacyOn && in.Layout.darwin() && !s.reconnect {
		if _, err := s.placeEnginePlist(p.To); err != nil {
			return err
		}
		if err := in.step("legacy engine plist placed"); err != nil {
			return err
		}
	}
	engineUnit := in.Layout.engineUnit()
	u, err := in.Systemd.Show(s.ctx, engineUnit)
	if err != nil {
		return err
	}
	enabled := u.UnitFileState == "enabled" || u.ActiveState == "active" || u.ActiveState == "failed" || u.ActiveState == "activating" || legacyOn
	if in.Layout.darwin() {
		// An engine turned off in Login Items (read before this run touched the job) is left off,
		// with the plist updated.
		enabled = s.enginePlistPlaced()
	}
	if s.reconnect {
		// Started once the machine is enrolled again: on the old state it would only stop.
		enabled = false
	}
	off := enabled && p.EngineOff
	healthy := false
	if enabled && !off {
		// Start limits apply to manual starts too: an old engine that hit its limit would make the
		// restart onto the fix fail.
		_ = in.Systemd.ResetFailed(s.ctx, engineUnit)
		s.engineStarting()
		start := in.Systemd.Restart
		if legacyOn && !in.Layout.darwin() {
			// Enable it too, so it also starts at the next boot.
			start = in.Systemd.EnableNow
		}
		if err := start(s.ctx, engineUnit); err != nil {
			return s.rollback(f, "restarting "+engineUnit+" failed: "+err.Error(), false)
		}
		s.forgetLegacyOn()
		p.Step = stepRestarted
		if err := s.save(); err != nil {
			return err
		}
		if err := in.step("restarted"); err != nil {
			return err
		}
		if err := s.health(p.To, p.OldConnected); err != nil {
			if errors.Is(err, ErrRevoked) {
				s.rec.Pending = nil
				s.rec.Result = removedResult + " during the update to " + p.To
				_ = s.save()
				return err
			}
			return s.rollback(f, reasonOf(err), false)
		}
		healthy = true
	}
	s.forgetLegacyOn()
	if p.PrevBefore != "" && p.PrevBefore != p.From && p.PrevBefore != p.To && !s.rec.failed(p.PrevBefore) {
		if err := s.removeVersion(p.PrevBefore); err != nil {
			return err
		}
	}
	s.pruneUnits()
	if vr := s.rec.Versions[p.To]; vr != nil {
		vr.Failed = false
	}
	s.rec.Pending, s.rec.Result = nil, ""
	if err := s.save(); err != nil {
		return err
	}
	in.say("updated from %s to %s", p.From, p.To)
	if off {
		// Off in Login Items: the user's choice stands.
		s.darwinEngineOff(p.To)
	}
	if healthy {
		s.holderBehind(p.To)
		return s.retireTmux(p.To, true)
	}
	if s.tmuxUnitOurs() && !s.tmuxVersion(p.To) {
		in.say("%s is left running until version %s's engine has run healthy: the next lem install or lem update retires it.", in.Layout.tmuxUnit(), p.To)
	}
	return nil
}

// A rollback never stops the holder: its shells are the user's work, and an engine that
// speaks its protocol goes on using it. One that does not leaves it running and says so; one
// from before there was a holder does not know of it, which is why it is said here.
func (s *session) holderKept(target string) {
	in := s.in
	st, err := in.Systemd.Show(s.ctx, in.Layout.holderUnit())
	if err != nil || st.LoadState == "not-found" || st.MainPID <= 0 {
		return
	}
	in.say("The terminal holder (pid %d) was left running with its terminals. If version %s cannot use it, its terminals stay open and out of Lem's reach until it ends: lem status says so. To end it and every terminal it holds: %s",
		st.MainPID, target, in.Layout.HolderStopCommand())
}

// An update never restarts the holder: its shells are the user's work. The new engine records
// what the holder it found lacks (holder.json), and the person is told once that a restart
// brings it level, and what that costs.
func (s *session) holderBehind(v string) {
	in := s.in
	u, err := in.Systemd.Show(s.ctx, in.Layout.engineUnit())
	if err != nil || u.MainPID <= 0 {
		return
	}
	var hs struct {
		PID   int      `json:"pid"`
		Phase string   `json:"phase"`
		Lacks []string `json:"lacks"`
	}
	if ok, err := in.readStateMax(holderStatusFile, 16<<10, &hs); !ok || err != nil || hs.PID != u.MainPID {
		return
	}
	what := "older than version " + v
	switch {
	case hs.Phase == "other-version":
		what = "from another version of Lem"
	case hs.Phase != "answers" || len(hs.Lacks) == 0:
		return
	}
	in.say("Lem's terminal service is %s; to update it, run %s (this closes the terminals open on this machine, and Lem Engine then starts the new one by itself).",
		what, in.Layout.HolderStopCommand())
}

// Written by the engine: what it last knew of the holder.
const holderStatusFile = "holder.json"

func (s *session) enginePlistPlaced() bool {
	_, err := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), plistEngine))
	return err == nil
}

func (s *session) pruneUnits() {
	for _, p := range []string{
		filepath.Join(s.in.Layout.UnitDir(), s.in.Layout.engineUnit()), filepath.Join(s.in.Layout.UnitDir(), s.in.Layout.tmuxUnit()),
		filepath.Join(s.in.Layout.ConfDir(), tmuxConf),
	} {
		d, err := openDir(filepath.Dir(p))
		if err != nil {
			continue
		}
		if b, ok, err := d.readFile(filepath.Base(p), 1<<20); err == nil && ok {
			s.rec.prune(p, sum(b))
		}
		d.close()
	}
}

func reasonOf(err error) string {
	var r *Refusal
	if errors.As(err, &r) {
		return r.What
	}
	return err.Error()
}

// Stop the engine first so nothing migrates a file after the floor check. Only a --rollback
// can find the engine off in Login Items: a failed update rolls back only an engine it started.
func (s *session) rollback(f *facts, reason string, manual bool) error {
	in := s.in
	p := s.rec.Pending
	target, failed := p.From, p.To
	engineUnit := in.Layout.engineUnit()
	p.Op, p.Reason, p.Manual = "rollback", reason, manual
	if err := s.save(); err != nil {
		return err
	}
	if err := in.Systemd.Stop(s.ctx, engineUnit); err != nil {
		return fmt.Errorf("install: stopping %s for the rollback: %w", engineUnit, err)
	}
	if err := in.step("stopped"); err != nil {
		return err
	}
	if err := s.floor(target); err != nil {
		what := ""
		fix := fmt.Sprintf("the data is safe and %s stays current. If it cannot connect and this machine is reachable only through Lem, someone with local or SSH access must install a fixed release", failed)
		s.rec.Result = fmt.Sprintf("update to %s failed (%s); cannot roll back across a format change; the fix is a newer release", failed, reason)
		if errors.Is(err, ErrTmux) {
			s.rec.Result = fmt.Sprintf("update to %s failed (%s); version %s needs tmux to run, and it is not installed", failed, reason, target)
		}
		if s.legacyVersion(target) {
			// Still an error: the installer cannot tell a control plane without /v1/engine/control from a
			// release that cannot connect, and 0 would tell a script the machine is healthy.
			s.rec.Result = fmt.Sprintf("update to %s failed (%s); cannot roll back across the rename to Lem Engine (v0.1.4); the fix is a newer release", failed, reason)
			what = s.rec.Result
			if strings.Contains(reason, reasonNotConnected) {
				s.rec.Result = fmt.Sprintf("update to %s: %s; there is no rollback across the rename to Lem Engine (v0.1.4). "+
					legacyLikelyCause+"; the engine is installed and will connect when it is. Otherwise the fix is a newer release", failed, reason)
				what = s.rec.Result
				fix = fmt.Sprintf("the data is safe, %s stays current, and its engine is enabled and keeps trying: expected when a machine is upgraded before its control plane (Machines on v0.1.x or v0.2.0-rc.1, docs/operations/upgrade.md). "+
					"If the control plane is already on v0.1.4 and this machine is reachable only through Lem, someone with local or SSH access must install a fixed release", failed)
			}
		}
		s.rec.Pending = nil
		if err := s.save(); err != nil {
			return err
		}
		var startErr error
		if (!in.Layout.darwin() || s.enginePlistPlaced()) && !p.EngineOff {
			_ = in.Systemd.ResetFailed(s.ctx, engineUnit)
			s.engineStarting()
			startErr = in.Systemd.Start(s.ctx, engineUnit)
		}
		if startErr == nil {
			s.forgetLegacyOn()
		}
		if what == "" {
			what = s.rec.Result + " (" + reasonOf(err) + ")"
		}
		if startErr != nil {
			what += "; starting it again failed: " + startErr.Error()
		}
		return refuse(ErrRollbackFloor, what, fix)
	}
	if s.rec.Versions[failed] == nil {
		s.rec.Versions[failed] = &versionRec{}
	}
	s.rec.Versions[failed].Failed = true
	if err := s.save(); err != nil {
		return err
	}
	if _, err := s.link(s.lib, currentLink, target, nil); err != nil {
		return err
	}
	if p.PrevBefore != "" && p.PrevBefore != target {
		if _, err := s.link(s.lib, previousLink, p.PrevBefore, nil); err != nil {
			return err
		}
	} else if _, err := s.removeLink(s.lib, previousLink, nil); err != nil {
		return err
	}
	if err := in.step("switched back"); err != nil {
		return err
	}
	s.holderKept(target)
	if _, err := s.placeUnits(target, failed, false); err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return err
	}
	if s.tmuxVersion(target) {
		// Its engine keeps its terminals in tmux: the server a newer version retired starts again, and
		// one still running is left as it is.
		if err := in.Systemd.EnableNow(s.ctx, in.Layout.tmuxUnit()); err != nil {
			return err
		}
		if err := in.step("tmux started"); err != nil {
			return err
		}
	}
	var herr error
	if (!in.Layout.darwin() || s.enginePlistPlaced()) && !p.EngineOff {
		_ = in.Systemd.ResetFailed(s.ctx, engineUnit)
		s.engineStarting()
		if err := in.Systemd.Start(s.ctx, engineUnit); err != nil {
			return err
		}
		if err := in.step("rollback started"); err != nil {
			return err
		}
		herr = s.health(target, p.OldConnected)
	}
	s.rec.Pending = nil
	if errors.Is(herr, ErrRevoked) && in.revokedOnDisk() {
		// Not a failed rollback: no version of the engine would start.
		s.rec.Result = fmt.Sprintf("%s during the rollback from %s to %s (%s)", removedResult, failed, target, reason)
		_ = s.save()
		return herr
	}
	if herr != nil {
		s.rec.Result = fmt.Sprintf("update to %s failed (%s); the rollback to %s failed too (%s)", failed, reason, target, reasonOf(herr))
		_ = s.save()
		hint := "see journalctl --user -u lem-engine.service"
		if in.Layout.darwin() {
			hint = "see the engine's log, " + in.Layout.EngineLog()
		}
		return refuse(ErrRollbackFailed, s.rec.Result, hint)
	}
	s.pruneUnits()
	if manual {
		s.rec.Result = ""
		if err := s.save(); err != nil {
			return err
		}
		if p.EngineOff {
			in.say("rolled back from %s to %s", failed, target)
			s.darwinEngineOff(target)
			return nil
		}
		in.say("rolled back from %s to %s, which is running", failed, target)
		return nil
	}
	s.rec.Result = fmt.Sprintf("update to %s failed (%s); rolled back to %s, which is running", failed, reason, target)
	if err := s.save(); err != nil {
		return err
	}
	return refuse(ErrUnhealthy, s.rec.Result, fmt.Sprintf("version %s is kept in %s for diagnosis", failed, s.lib.join(failed)))
}

// A persisted file that exists but cannot be read is refused (fail closed).
func (s *session) floor(target string) error {
	if s.legacyVersion(target) {
		return legacyNoRollback(ErrRollbackFloor, target)
	}
	m, _, err := s.storedRelease(target)
	if err != nil {
		return err
	}
	// Checked before the update and the --rollback too; this is for a rollback resumed after tmux went.
	if err := s.tmuxForRollback(target, "the rollback"); err != nil {
		return err
	}
	return s.readsDisk(ErrRollbackFloor, m, "the rollback")
}

// A sharing engine writes state schema 2 while declaring `format state 1` and
// `format statereads 2`, so the reads line decides.
func (s *session) readsDisk(kind error, m *release.Manifest, what string) error {
	target := m.Version.String()
	for _, k := range stateKinds {
		n, present, err := s.in.diskSchema(k.file)
		if err != nil {
			return refuse(kind, fmt.Sprintf("%s exists but cannot be read for its schema (%v), so %s cannot show that version %s reads it", k.file, err, what, target), "")
		}
		if !present {
			continue
		}
		if t, ok := m.Reads(k.kind); !ok || n > t {
			return refuse(kind, fmt.Sprintf("%s on disk has schema %d, which version %s does not read", k.file, n, target), "")
		}
	}
	if t, ok := m.Reads(recordKind); !ok || s.rec.Schema > t {
		return refuse(kind, fmt.Sprintf("install.json has schema %d, which version %s does not read", s.rec.Schema, target), "")
	}
	return nil
}

// Not the signature: its key may no longer be trusted.
func (in *Installer) rollbackCmd(ctx context.Context) error {
	f, err := in.preflight(ctx, "")
	if err != nil {
		return err
	}
	s, err := in.open(ctx, false, false)
	if err != nil {
		return err
	}
	defer s.close()
	if err := s.resume(f); err != nil {
		return err
	}
	cur, err := s.versionLink(currentLink)
	if err != nil {
		return err
	}
	prev, err := s.versionLink(previousLink)
	if err != nil {
		return err
	}
	if prev == "" || prev == cur || s.rec.failed(prev) {
		return refuse(ErrNoRollbackTarget, "there is no previous version to roll back to", "install the version you want with lem install --from DIR --allow-downgrade")
	}
	if s.legacyVersion(prev) {
		return legacyNoRollback(ErrNoRollbackTarget, prev)
	}
	if err := s.checkVersion(prev); err != nil {
		return err
	}
	if err := s.tmuxForRollback(prev, "rolling back to it"); err != nil {
		return err
	}
	engine, err := in.Systemd.Show(ctx, in.Layout.engineUnit())
	if err != nil {
		return err
	}
	s.rec.Pending = &pending{Op: "rollback", From: prev, To: cur, Step: stepSwitched, OldConnected: in.connected(engine), Manual: true, EngineOff: s.engineOff(engine)}
	if err := s.save(); err != nil {
		return err
	}
	return s.rollback(f, "requested with --rollback", true)
}

func (s *session) checkVersion(v string) error {
	if _, _, err := s.storedRelease(v); err != nil {
		return err
	}
	vd, err := s.lib.sub(v)
	if err != nil {
		return err
	}
	defer vd.close()
	b, ok, err := vd.readFile("lem", maxFile)
	if err != nil {
		return err
	}
	if !ok || !s.rec.hasHash(vd.join("lem"), sum(b)) {
		return refuse(ErrNotOurs, fmt.Sprintf("%s is missing or changed since it was installed", vd.join("lem")), "reinstall that version with lem install --from DIR")
	}
	_, err = s.templates(v)
	return err
}
