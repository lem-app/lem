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
	"crypto/x509"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/lem-app/lem/internal/release"
)

type InstallOptions struct {
	From               string
	CP                 string
	NoEnroll           bool
	CAFile             string
	EnableLinger       bool
	AcceptFormatChange bool
	AllowDowngrade     bool
	Force              bool
}

func (in *Installer) Install(ctx context.Context, opt InstallOptions) error {
	if in.Layout.darwin() && opt.EnableLinger {
		return refuse(ErrNotOnMacOS, "--enable-linger: macOS has no linger. "+noGUILogin,
			"run lem install without --enable-linger; for a Mac that must come back after a reboot, turn on automatic login (it needs FileVault off)")
	}
	f, err := in.preflight(ctx, opt.CP)
	if err != nil {
		return err
	}
	if opt.From == "" {
		return refuse(ErrLayout, "lem install needs --from DIR: a directory holding lem-release.txt, its .minisig and the tarball",
			"to fetch and install the latest release, run install.sh (curl -fsSL https://lem.gg/install.sh | sh): over an installed Lem it updates it")
	}
	if !filepath.IsAbs(opt.From) {
		return refuse(ErrLayout, "the release directory must be an absolute path: "+opt.From, "")
	}
	if err := in.stagingGone(opt); err != nil {
		return err
	}
	rel, err := release.ReadDir(in.Keys, opt.From)
	if err != nil {
		return err
	}
	in.say("release %s (%s), signed by key %s", rel.Manifest.Version, rel.Manifest.Date, rel.KeyID)
	var ca []byte
	if opt.CAFile != "" {
		if ca, err = readCA(opt.CAFile); err != nil {
			return err
		}
	}
	s, err := in.open(ctx, true, false)
	if err != nil {
		return err
	}
	defer s.close()
	if err := s.adoptBootstrapDirs(opt.From); err != nil {
		return err
	}
	if err := s.cleanStaging(opt.From); err != nil {
		return err
	}
	if err := s.legacyCheck(); err != nil {
		return err
	}
	if err := s.resume(f); err != nil {
		return err
	}
	cur, err := s.versionLink(currentLink)
	if err != nil {
		return err
	}
	v := rel.Manifest.Version.String()
	force := false
	if opt.Force {
		if force, err = in.Prompt.Confirm("Replace unit files you changed with the release's?"); err != nil {
			return err
		}
	}
	engineUnitChanged := false
	// So a failed bootstrap takes back only a plist this run placed.
	tmuxPlistFresh := false
	if in.Layout.darwin() {
		_, err := os.Lstat(filepath.Join(in.Layout.UnitDir(), plistTmux))
		tmuxPlistFresh = errors.Is(err, os.ErrNotExist)
	}
	if cur != "" && cur != v {
		if err := s.update(rel, opt.From, f, updateFlags{
			allowDowngrade: opt.AllowDowngrade, acceptFormat: opt.AcceptFormatChange, ca: ca, force: force,
		}); err != nil {
			return err
		}
	} else {
		st, err := s.stage(rel, opt.From)
		if err != nil {
			return err
		}
		if err := s.buildVersion(rel, st); err != nil {
			st.remove()
			return err
		}
		err = s.verifyUnits(st, v, f.tmux)
		st.remove()
		if err == nil && in.Layout.darwin() {
			// Before anything is placed: a plist in ~/Library/LaunchAgents loads at the next login anyway, so
			// a refusal must leave none. launchd creates no directory, and tmux does not create -S's parent.
			err = s.makeRunDir()
		}
		if err != nil {
			if cur == "" {
				_ = s.removeVersion(v)
			}
			return err
		}
		if err := s.putCA(ca); err != nil {
			return err
		}
		if _, err := s.link(s.lib, currentLink, v, nil); err != nil {
			return err
		}
		p, err := s.placeUnits(v, f.tmux, "", force)
		if err != nil {
			return err
		}
		if p.any() || cur == "" {
			if err := in.Systemd.DaemonReload(ctx); err != nil {
				return err
			}
		}
		if p.terminalsPending() && cur != "" {
			if in.Layout.darwin() {
				in.say("%s", in.darwinTerminalsPending())
			} else {
				in.say("terminal server restart pending: lem-tmux.service or tmux.conf changed; restarting it ends every terminal. Run lem update --restart-terminals when convenient.")
			}
		}
		engineUnitChanged = p[in.Layout.engineUnit()]
	}
	if err := s.binLink(); err != nil {
		return err
	}
	if in.Layout.darwin() && cur == "" {
		// macOS 26 titles it "App Background Activity", macOS 15 "Background Items Added".
		in.say("macOS may now notify you that Lem can run in the background (\"App Background Activity\", or \"Background Items Added\" before macOS 26): Lem's LaunchAgents appear in System Settings > General > Login Items & Extensions as \"tmux\" and, once the machine is enrolled, \"lem\". Turning them off there stops Lem; lem update and lem install leave \"lem\" off.")
	}
	if err := in.Systemd.EnableNow(ctx, in.Layout.tmuxUnit()); err != nil {
		if tmuxPlistFresh {
			// A placed plist loads at the next login: one this run placed and could not start is taken back;
			// one there before is not this run's to remove.
			s.unplace(plistTmux)
		}
		return err
	}
	if err := s.in.step("units placed"); err != nil {
		return err
	}
	if err := s.enrollStep(opt); err != nil {
		return err
	}
	if _, _, err := s.retireLegacy(); err != nil {
		return err
	}
	off, err := s.startEngine(v, f.tmux, engineUnitChanged)
	if err != nil {
		return err
	}
	s.forgetLegacyOn()
	if err := s.lingerStep(opt.EnableLinger); err != nil {
		return err
	}
	if err := s.clearSettledLegacyResult(); err != nil {
		return err
	}
	s.removeFromDir(opt.From)
	if off {
		in.say("Lem %s is installed, and off in Login Items. lem status shows the machine.", v)
		in.pathNote()
		return nil
	}
	in.say("Lem %s is installed and running. lem status shows the machine.", v)
	in.pathNote()
	return nil
}

func (s *session) binLink() error {
	bd, err := s.dirAt(s.in.Layout.BinDir())
	if err != nil {
		return err
	}
	defer bd.close()
	_, err = s.link(bd, "lem", s.in.Layout.CurrentBin(), func(cur string) bool { return isUnder(cur, s.in.Layout.Lib()) })
	if errors.Is(err, ErrNotOurs) {
		s.in.say("note: %s is not Lem's (%v); it is left alone. Run Lem as %s.", bd.join("lem"), err, s.in.Layout.CurrentBin())
		return nil
	}
	return err
}

func readCA(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, refuse(ErrLayout, "--ca-file: "+err.Error(), "")
	}
	if len(b) > 1<<20 {
		return nil, refuse(ErrLayout, "--ca-file is larger than 1 MiB", "")
	}
	pool := x509.NewCertPool()
	if blk, _ := pem.Decode(b); blk == nil || !pool.AppendCertsFromPEM(b) {
		return nil, refuse(ErrLayout, "--ca-file holds no PEM certificate", "pass the control plane's CA certificate in PEM form")
	}
	return b, nil
}

// A ca.pem the installer did not write is not replaced.
func (s *session) putCA(ca []byte) error {
	if ca == nil {
		return nil
	}
	d, err := s.dirAt(s.in.Layout.ConfDir())
	if err != nil {
		return err
	}
	defer d.close()
	_, err = s.put(d, caFile, ca, 0o600, strict, nil)
	return err
}

// An existing enrollment always wins over the default control plane.
func (s *session) enrollStep(opt InstallOptions) error {
	in := s.in
	have, err := in.enrolledTo()
	if err != nil {
		return err
	}
	if have != "" {
		in.say("enrolled to %s", have)
		return nil
	}
	cp := opt.CP
	if opt.NoEnroll {
		return refuse(ErrEnrollPending, "Lem is installed, not enrolled (--no-enroll); Lem Engine starts once this machine is enrolled.",
			"To enrol it and start Lem, run in a terminal (without --cp it enrols to "+defaultCPHint(in.DefaultCP)+"):\n\n    "+s.resumeCommand(opt, "")+"\n")
	}
	switch {
	case cp != "":
		in.say("enrolling this machine to %s", cp)
	case in.DefaultCP != "":
		cp = in.DefaultCP
		in.say("enrolling this machine to %s, the hosted service (the default: for your own control plane, stop and pass --cp https://<yours>)", cp)
	case in.Prompt.Interactive():
		if cp, err = in.Prompt.Ask("Control plane to enrol this machine to (for example https://lem.example): "); err != nil {
			return err
		}
		cp = strings.TrimSpace(cp)
	}
	if cp == "" {
		return refuse(ErrEnrollPending, "Lem is installed, not enrolled: no control plane was given.",
			"To enrol it and start Lem, run in a terminal:\n\n    "+s.resumeCommand(opt, "https://<control plane>")+"\n")
	}
	explicit := ""
	if cp != in.DefaultCP {
		explicit = cp
	}
	finish := "To enrol it and start Lem, run this in a terminal:\n\n    " + s.resumeCommand(opt, explicit) +
		"\n\n  (or add --expect-issuer URL --expect-account EMAIL to approve unattended)"
	err = in.Enroll.Enroll(s.ctx, cp)
	switch {
	case errors.Is(err, ErrEnrollmentNeedsConsent):
		return refuse(ErrEnrollPending, "Lem is installed. One step is left: enrolling this machine to "+cp+
			" needs you at a terminal to confirm who approved it, and there is none here.", finish)
	case errors.Is(err, ErrEnrollmentDeclined):
		// Not "one step left": the code was approved and the account refused here.
		return refuse(ErrEnrollFailed, "Nothing was enrolled: the account that approved this machine's code was not accepted here.",
			"If you did not approve the code yourself, someone else saw it: do not try again until you know who.\n"+
				"Lem stays installed. To enrol later (with a new code), run in a terminal:\n\n    "+s.resumeCommand(opt, explicit)+"\n")
	case err != nil:
		return refuse(ErrEnrollFailed, "Lem is installed, but enrolling this machine failed: "+err.Error(),
			"To try again, run in a terminal:\n\n    "+s.resumeCommand(opt, explicit)+"\n")
	}
	return s.in.step("enrolled")
}

// A later run may remove the staging directory the resume command names; then the way on is the
// install line again.
func (in *Installer) stagingGone(opt InstallOptions) error {
	if filepath.Dir(opt.From) != in.Layout.Lib() || !stagingRE.MatchString(filepath.Base(opt.From)) {
		return nil
	}
	if _, err := os.Lstat(opt.From); !errors.Is(err, os.ErrNotExist) {
		return nil
	}
	line := "curl -fsSL https://lem.gg/install.sh | sh"
	if opt.CP != "" {
		line += " -s -- --cp " + shellQuote(opt.CP)
	}
	return refuse(ErrLayout, "the release directory "+opt.From+" is gone: a later lem install or install.sh run removed it",
		"run the install line again, which fetches and verifies the release afresh:\n\n    "+line+"\n")
}

// lem by absolute path: ~/.local/bin may not be on PATH yet.
func (s *session) resumeCommand(opt InstallOptions, cp string) string {
	c := shellQuote(s.in.Layout.CurrentBin()) + " install --from " + shellQuote(opt.From)
	if cp != "" {
		c += " --cp " + shellQuote(cp)
	}
	if opt.EnableLinger {
		c += " --enable-linger"
	}
	return c
}

func shellQuote(s string) string {
	if s != "" && strings.Trim(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./:=@%+-") == "" {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func defaultCPHint(def string) string {
	if def == "" {
		return "nothing: add --cp https://<control plane>"
	}
	return def
}

// A fresh install whose engine fails to start or become healthy is booted out and its plist taken
// back, so nothing respawns at login. A plist present with its job unloaded is off in Login Items.
func (s *session) startEngine(v, tmux string, unitChanged bool) (off bool, err error) {
	if !s.in.Layout.darwin() {
		return false, s.startEngineUnit(v, unitChanged)
	}
	_, statErr := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), plistEngine))
	fresh := statErr != nil
	if !fresh {
		u, err := s.in.Systemd.Show(s.ctx, plistEngine)
		if err != nil {
			return false, err
		}
		off = s.engineOff(u)
	}
	changed, err := s.placeEnginePlist(v, tmux)
	if err != nil {
		return false, err
	}
	if off {
		s.darwinEngineOff(v)
		return true, nil
	}
	s.engineStarting()
	err = s.startEngineUnit(v, unitChanged || changed)
	if err != nil && fresh && !errors.Is(err, ErrRevoked) {
		if serr := s.in.Systemd.Stop(s.ctx, plistEngine); serr != nil {
			s.in.say("note: launchctl bootout gg.lem.engine: %v", serr)
		}
		s.unplace(plistEngine)
		s.in.say("the engine's LaunchAgent was taken back, so that it does not start at the next login; lem install starts it again")
	}
	return false, err
}

func (s *session) startEngineUnit(v string, unitChanged bool) error {
	in := s.in
	u, err := in.Systemd.Show(s.ctx, s.in.Layout.engineUnit())
	if err != nil {
		return err
	}
	if u.ActiveState == "active" && !unitChanged {
		if exe, err := in.Host.Exe(u.MainPID); err == nil && isUnder(exe, existingReal(filepath.Join(s.lib.path, v))) {
			if u.UnitFileState != "enabled" {
				return in.Systemd.EnableNow(s.ctx, s.in.Layout.engineUnit())
			}
			return nil
		}
	}
	if in.Layout.darwin() && u.LoadState == "loaded" && u.ActiveState != "active" {
		// A loaded launchd job between respawns keeps the plist it was bootstrapped with.
		err = in.Systemd.Restart(s.ctx, in.Layout.engineUnit())
	} else if u.ActiveState == "active" {
		err = in.Systemd.Restart(s.ctx, s.in.Layout.engineUnit())
		if err == nil && u.UnitFileState != "enabled" {
			err = in.Systemd.EnableNow(s.ctx, s.in.Layout.engineUnit())
		}
	} else {
		_ = in.Systemd.ResetFailed(s.ctx, s.in.Layout.engineUnit())
		err = in.Systemd.EnableNow(s.ctx, s.in.Layout.engineUnit())
	}
	if err != nil {
		return err
	}
	if err := s.in.step("engine started"); err != nil {
		return err
	}
	return s.health(v, false)
}

const LingerQuestion = "Keep Lem running when you're not logged in? Recommended for servers (runs loginctl enable-linger)"

func (s *session) lingerStep(flag bool) error {
	in := s.in
	if in.Layout.darwin() {
		in.say("%s", darwinLifetime)
		return nil
	}
	on, err := in.Systemd.Linger(s.ctx)
	if err != nil || on {
		return nil
	}
	in.say("Linger is off: when you log out, the engine and every shell in Lem stop.")
	yes := flag
	if !yes {
		if yes, err = in.Prompt.ConfirmDefaultYes(LingerQuestion); err != nil {
			return err
		}
	}
	if !yes {
		in.say("Linger left off: Lem stops when you log out. To keep it running later: loginctl enable-linger (or lem install --enable-linger)")
		return nil
	}
	s.rec.Linger = true
	if err := s.save(); err != nil {
		return err
	}
	if err := in.Systemd.SetLinger(s.ctx, true); err != nil {
		s.rec.Linger = false
		_ = s.save()
		in.say("loginctl enable-linger was refused (%v). This distribution needs an administrator: sudo loginctl enable-linger %s", err, in.Env["USER"])
	}
	return nil
}

// Only from a marked staging directory directly in the library, and only those exact paths.
func (s *session) adoptBootstrapDirs(from string) error {
	if from == "" || filepath.Dir(existingReal(from)) != existingReal(s.lib.path) || !stagingRE.MatchString(filepath.Base(from)) {
		return nil
	}
	d, err := s.lib.sub(filepath.Base(from))
	if err != nil {
		return nil
	}
	b, ok, err := d.readFile(stagingMark, 4<<10)
	d.close()
	if err != nil || !ok {
		return nil
	}
	lib := s.in.Layout.Lib()
	allowed := map[string]bool{}
	for q := lib; isUnder(q, s.in.Layout.Home) && q != s.in.Layout.Home; q = filepath.Dir(q) {
		allowed[q] = true
	}
	changed := false
	// Outermost first, as createdDirs orders them.
	for _, q := range s.in.Layout.createdDirs() {
		if !allowed[q] {
			continue
		}
		for _, l := range strings.Split(string(b), "\n") {
			if l == q {
				changed = s.rec.recordDir(q) || changed
			}
		}
	}
	if changed {
		return s.save()
	}
	return nil
}

func (s *session) removeFromDir(from string) {
	from = existingReal(from)
	if filepath.Dir(from) != existingReal(s.lib.path) || !stagingRE.MatchString(filepath.Base(from)) {
		return
	}
	d, err := s.lib.sub(filepath.Base(from))
	if err != nil {
		return
	}
	if err := s.removeStagingDir(d, filepath.Base(from)); err != nil {
		s.in.say("note: could not remove %s: %v", from, err)
	}
}

func (s *session) resume(f *facts) error {
	p := s.rec.Pending
	if p == nil {
		return nil
	}
	in := s.in
	in.say("an earlier %s was interrupted (%s); finishing it first", p.what(), p.Step)
	if p.Op == "rollback" {
		return s.rollback(f, p.Reason, p.Manual)
	}
	cur, err := s.versionLink(currentLink)
	if err != nil {
		return err
	}
	// The link is the truth: a run killed between renaming current and saving the step has switched.
	if cur != p.To {
		s.rec.Pending = nil
		if err := s.save(); err != nil {
			return err
		}
		if prev, _ := s.versionLink(previousLink); prev != p.To {
			return s.removeVersion(p.To)
		}
		return nil
	}
	return s.finishUpdate(f, false, false)
}
