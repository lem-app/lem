// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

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

// UpdateOptions are `lem update`'s flags.
type UpdateOptions struct {
	From               string // --from DIR
	Version            string // --version vX.Y.Z: the release in DIR must be this one
	Check              bool   // --check: report DIR's release against the installed one
	Rollback           bool   // --rollback: back to previous
	AllowDowngrade     bool   // --allow-downgrade (and an interactive yes)
	AcceptFormatChange bool   // --accept-format-change
	RestartTerminals   bool   // --restart-terminals (and a yes when interactive)
}

type updateFlags struct {
	allowDowngrade, acceptFormat, restartTerminals, force bool
	ca                                                    []byte
}

// Update is `lem update` (ADR-0005 §8), entirely in the installed (old)
// binary under its lock: verify with its pinned keys, the downgrade rule,
// the format-change consent, stage V/, render and verify V's units, switch
// current, place the units, restart the engine, health-check, and roll
// back automatically on failure.
//
// On macOS the sequence is the same through the launchd Systemd (ADR-0008
// §6.7): the engine's plist is re-rendered (it names V/lem) and placed, and
// the engine's "restart" is a bootout, waited for, then a bootstrap; the
// tmux job is never restarted without --restart-terminals.
func (in *Installer) Update(ctx context.Context, opt UpdateOptions) error {
	if opt.Rollback {
		return in.rollbackCmd(ctx)
	}
	fetched := opt.From == ""
	if fetched && opt.RestartTerminals && !opt.Check && in.insideLem(ctx) {
		// The re-run outside this terminal fetches for itself: a download
		// made here would be removed before the transient unit reads it.
		if opt.AllowDowngrade {
			return refuse(ErrDowngrade, "a downgrade needs an interactive yes, which a re-run outside this terminal cannot give", "run the downgrade without --restart-terminals")
		}
		args := []string{"update", "--restart-terminals"}
		if opt.Version != "" {
			args = append(args, "--version", opt.Version)
		}
		if opt.AcceptFormatChange {
			args = append(args, "--accept-format-change")
		}
		return in.reRun(ctx, "Restarting the terminal server ends every terminal, this one included.", args)
	}
	if fetched {
		// Preflight and the lock first, then the fetch inside the session
		// (review installer-release-2, F-1): no download for a machine
		// preflight refuses, and no other run's cleanStaging can remove
		// this run's staging directory while it downloads.
		f, err := in.preflight(ctx, "")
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
	if opt.RestartTerminals && in.insideLem(ctx) {
		if opt.AllowDowngrade {
			return refuse(ErrDowngrade, "a downgrade needs an interactive yes, which a re-run outside this terminal cannot give", "run the downgrade without --restart-terminals")
		}
		args := []string{"update", "--from", absPath(opt.From), "--restart-terminals"}
		if opt.AcceptFormatChange {
			args = append(args, "--accept-format-change")
		}
		return in.reRun(ctx, "Restarting the terminal server ends every terminal, this one included.", args)
	}
	f, err := in.preflight(ctx, "")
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

// finishFromDir is the update under the lock, from the verified release in
// opt.From: leftover staging cleaned (opt.From kept), an interrupted run
// finished, then the update itself.
func (s *session) finishFromDir(rel *release.Release, opt UpdateOptions, f *facts) error {
	if err := s.legacyCheck(); err != nil {
		return err
	}
	if err := s.cleanStaging(opt.From); err != nil {
		return err
	}
	if err := s.resume(f); err != nil {
		return err
	}
	return s.update(rel, opt.From, f, updateFlags{
		allowDowngrade: opt.AllowDowngrade, acceptFormat: opt.AcceptFormatChange, restartTerminals: opt.RestartTerminals,
	})
}

func absPath(p string) string {
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}

// check is --check: the release in DIR against the installed one.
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

func orNone(s string) string {
	if s == "" {
		return "none"
	}
	return s
}

// formatChanges lists the persisted engine files whose schema differs
// between the installed release and the new one (§8.3), counting a file
// as present when it exists, cannot be read, or the machine is enrolled:
// an enrolled engine writes every file it owns on its first start, inside
// the health window, so a state.json absent now is written in the new
// schema before the rollback's floor reads it (review installer-core-2,
// F-1). A machine never enrolled has none of them, so a first install (or
// one resumed with a newer release) needs no consent. install.json is not
// among them: the old binary, which runs the whole update and its
// rollback, writes it itself.
func (in *Installer) formatChanges(old, new *release.Manifest) []string {
	_, enrolled, err := in.diskSchema("enrollment.json")
	enrolled = enrolled || err != nil
	var out []string
	for _, k := range stateKinds {
		if _, present, err := in.diskSchema(k.file); err == nil && !present && !enrolled {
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

// update moves the installation from current to rel (§8.4's sequence).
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
		if err := s.clearSettledLegacyResult(); err != nil { // legacy.go: delete after v0.2
			return err
		}
		if fl.restartTerminals {
			return s.restartTerminals(true)
		}
		return nil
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
		// As the rollback floor: an older release that cannot read the
		// files on disk (a state.json that holds a share, for one from
		// before sharing) would run degraded, so it is not offered.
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
	if ch := in.formatChanges(curMan, rel.Manifest); len(ch) > 0 {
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
	engine, err := in.Systemd.Show(s.ctx, in.Layout.engineUnit())
	if err != nil {
		return err
	}
	oldConnected, engineOff := in.connected(engine), s.engineOff(engine)
	if s.legacyPresent() {
		// The running engine is the pre-v0.1.4 unit (legacy.go; delete after
		// v0.2): its connection is the one the new engine must match, and
		// on macOS its job is the one that may be off in Login Items.
		old, err := in.Systemd.Show(s.ctx, in.Layout.legacyEngineUnit())
		if err != nil {
			return err
		}
		oldConnected, engineOff = in.connected(old), s.legacyOff(old)
	}
	if downgrade && !s.legacyPresent() && engine.ActiveState == "active" {
		// The running engine may have written a share since the check
		// before the prompt: as the rollback does, stop it, so that nothing
		// writes, and read the disk again. Refused, it starts again as it
		// was; the downgrade restarts it onto the older release otherwise.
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
		err = s.verifyUnits(st, v, f.tmux)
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
	return s.finishUpdate(f, fl.restartTerminals, fl.force)
}

// finishUpdate places the new units, restarts the engine and checks health;
// on failure it rolls back (§8.4). It also finishes an interrupted update.
func (s *session) finishUpdate(f *facts, restartTerminals, force bool) error {
	in := s.in
	p := s.rec.Pending
	pl, err := s.placeUnits(p.To, f.tmux, p.From, force)
	if err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return err
	}
	if err := in.step("placed"); err != nil {
		return err
	}
	// Over a version from before v0.1.4 the running engine is the old unit:
	// it goes now, and the new unit starts in its place (legacy.go; removes
	// the pre-v0.1.4 names, delete after v0.2). A run killed after it
	// stopped the old unit left a record in Lib that it was on, which
	// retireLegacy reads, with or without the old unit file.
	legacyOn, _, err := s.retireLegacy()
	if err != nil {
		return err
	}
	if legacyOn && in.Layout.darwin() {
		if _, err := s.placeEnginePlist(p.To, f.tmux); err != nil {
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
		// On macOS a placed engine plist is the enabled engine (it is placed
		// only once the machine is enrolled, S2), and placeUnits has just
		// re-rendered it to name p.To's lem. launchd's "restart" is a
		// bootout, waited for, then a bootstrap that reads it. An engine
		// turned off in Login Items (p.EngineOff, read before this run
		// touched the job) is left off, with the plist updated (F7).
		enabled = s.enginePlistPlaced()
	}
	off := enabled && p.EngineOff
	if enabled && !off {
		// Start limits apply to manual starts too: an old engine that hit
		// its limit would make the restart onto the fix fail (S-2).
		_ = in.Systemd.ResetFailed(s.ctx, engineUnit)
		s.engineStarting()
		start := in.Systemd.Restart
		if legacyOn && !in.Layout.darwin() {
			// The new unit replaces a pre-v0.1.4 one that was enabled: enable
			// it too, so that it also starts at the next boot (legacy.go).
			start = in.Systemd.EnableNow
		}
		if err := start(s.ctx, engineUnit); err != nil {
			return s.rollback(f, "restarting "+engineUnit+" failed: "+err.Error(), false)
		}
		s.forgetLegacyOn() // legacy.go: the new engine has started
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
				s.rec.Result = "the owner removed this machine during the update to " + p.To
				_ = s.save()
				return err
			}
			return s.rollback(f, reasonOf(err), false)
		}
	}
	s.forgetLegacyOn() // legacy.go: started above, or left off on purpose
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
		// Off in Login Items (F7): the user's choice stands. The plist
		// names p.To's lem, which is what runs once it is turned on.
		s.darwinEngineOff(p.To)
	}
	if pl.terminalsPending() {
		return s.restartTerminals(restartTerminals)
	}
	return nil
}

// enginePlistPlaced reports a gg.lem.engine.plist in ~/Library/LaunchAgents
// (macOS): the engine is enabled.
func (s *session) enginePlistPlaced() bool {
	_, err := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), plistEngine))
	return err == nil
}

// restartTerminals restarts lem-tmux.service only with --restart-terminals
// and a yes (when interactive); otherwise it says a restart is pending. On
// macOS the restart is a bootout of gg.lem.tmux, waited for, and a
// bootstrap of the placed plist.
func (s *session) restartTerminals(flag bool) error {
	in := s.in
	if !flag {
		if in.Layout.darwin() {
			in.say("%s", in.darwinTerminalsPending())
			return nil
		}
		in.say("terminal server restart pending: lem-tmux.service or tmux.conf changed; restarting it ends every terminal. When convenient: lem update --from DIR --restart-terminals")
		return nil
	}
	if in.Prompt.Interactive() {
		ok, err := in.Prompt.Confirm("Restart the terminal server now? It ends every terminal.")
		if err != nil || !ok {
			return err
		}
	}
	return in.Systemd.Restart(s.ctx, in.Layout.tmuxUnit())
}

// pruneUnits keeps, for each placed file, only its current content's hash.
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

// rollback is §8.4's rollback sequence, in this (old) binary: stop the
// engine, so nothing migrates a file after the next step; check the floor
// on the files now on disk; mark the failed version and switch back;
// re-render the previous version's own templates over the files the update
// wrote; reset-failed, start and health-check the rollback too.
//
// On macOS (ADR-0008 §6.7) the same five steps: (1) bootout gg.lem.engine,
// waited for; (2) the floor; (3) mark V failed, switch current back; (4)
// re-render the previous version's plist, which names its own lem; (5)
// bootstrap and health-check. With no engine plist placed (never enrolled)
// there is no engine to start, as there was none to restart; nor with the
// engine off in Login Items when the operation began (pending.EngineOff, F7).
// Only a --rollback can be both off and here: a failed update rolls back
// only an engine it started.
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
		if s.legacyVersion(target) {
			// legacy.go (delete after v0.2): the update from a version from
			// before v0.1.4. One that only did not connect is, most likely, a
			// machine upgraded before its control plane, as upgrade.md has
			// every machine reachable only through Lem do: its engine dials
			// /v1/engine/control, which a v0.1.3 control plane does not serve.
			// It is still an error (the installer cannot tell that from a
			// release that cannot connect, and a 0 would tell a script the
			// machine is healthy), named with its likely cause.
			s.rec.Result = fmt.Sprintf("update to %s failed (%s); cannot roll back across the rename to Lem Engine (v0.1.4); the fix is a newer release", failed, reason)
			what = s.rec.Result
			if strings.Contains(reason, reasonNotConnected) {
				s.rec.Result = fmt.Sprintf("update to %s: %s; there is no rollback across the rename to Lem Engine (v0.1.4). "+
					legacyLikelyCause+"; the engine is installed and will connect when it is. Otherwise the fix is a newer release", failed, reason)
				what = s.rec.Result
				fix = fmt.Sprintf("the data is safe, %s stays current, and its engine is enabled and keeps trying: expected when a machine is upgraded before its control plane (Upgrading to v0.1.4, docs/operations/upgrade.md). "+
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
			s.forgetLegacyOn() // legacy.go: started, or left off on purpose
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
	if _, err := s.placeUnits(target, f.tmux, failed, false); err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return err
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

// floor is the rollback floor, read from disk after the engine is stopped
// (§8.3): a target whose manifest does not read the schema of a persisted
// file now on disk is refused, and so is a persisted file that exists but
// cannot be read (fail closed). Unknown kinds are not this binary's
// business.
func (s *session) floor(target string) error {
	if s.legacyVersion(target) {
		return legacyNoRollback(ErrRollbackFloor, target) // legacy.go: delete after v0.2
	}
	m, _, err := s.storedRelease(target)
	if err != nil {
		return err
	}
	return s.readsDisk(ErrRollbackFloor, m, "the rollback")
}

// readsDisk refuses (as kind) a release m that does not read the schema of
// every persisted file on disk, or install.json's. What m reads of a kind
// is its `format <kind>` line or, if larger, its `format <kind>reads` line
// (release.Manifest.Reads): an engine that shares writes state.json
// schema 2 while its manifest declares `format state 1` and `format
// statereads 2` (ADR-0010 §16 item 10), so a rollback onto it, or from one
// sharing release to another, reads a shared state; one onto a release
// from before sharing (v0.1.6 and older: no statereads line) does not.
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

// rollbackCmd is `lem update --rollback`: previous, after re-checking its
// stored files against their recorded hashes (not the signature: its key
// may no longer be trusted, §8.1).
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
		return legacyNoRollback(ErrNoRollbackTarget, prev) // legacy.go: delete after v0.2
	}
	if err := s.checkVersion(prev); err != nil {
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

// checkVersion re-checks a version directory against the record: its
// manifest and every installed file present with a recorded hash.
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
