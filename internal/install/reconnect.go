// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

// Connects a machine its owner removed again, as a new machine: the old state directory, with its key
// and its record of the removal, is renamed aside, and the machine enrolls as any new one does.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/lem-app/lem/internal/release"
)

const (
	// The control plane to enroll to, kept from before the old state directory is renamed until the
	// machine is enrolled: a run cut short in between would otherwise go to the default one.
	reconnectName = "reconnect-to"

	removedResult = "the owner removed this machine"
	removedWhat   = "This machine was removed from your Lem account."
)

// InstallLine is the command that installs Lem over version. The line alone takes the latest stable
// release, which is older than a release candidate and refused over one, so a candidate is named.
func InstallLine(version, cp, caFile string) string {
	args := ""
	if v, err := release.ParseVersion(version); err == nil && v.RC != 0 {
		args += " --version v" + v.String()
	}
	if cp != "" {
		args += " --cp " + shellQuote(cp)
	}
	if caFile != "" {
		args += " --ca-file " + shellQuote(caFile)
	}
	if args != "" {
		args = " -s --" + args
	}
	return "curl -fsSL https://lem.gg/install.sh | sh" + args
}

func ReconnectHow(version, cp, caFile string) string {
	return "To connect it again as a new machine, run this in a terminal and answer yes:\n\n    " + InstallLine(version, cp, caFile) + "\n"
}

// offerReconnect turns a run stopped by the removal into one that goes on, once the person says yes:
// nil, and enrollStep then sets the old state aside. Any other error comes back as it is. Only the
// engine's own record counts: exit status 3 alone could be a crash. m is the release this run installs.
func (s *session) offerReconnect(err error, opt InstallOptions, m *release.Manifest) error {
	in := s.in
	if !errors.Is(err, ErrRevoked) || s.reconnect || opt.NoEnroll || !in.revokedOnDisk() {
		return err
	}
	cur, lerr := s.versionLink(currentLink)
	if lerr != nil {
		return lerr
	}
	v := m.Version.String()
	if older(v, cur) && !opt.AllowDowngrade {
		// The update would refuse it, after the yes.
		return refuse(ErrDowngrade, fmt.Sprintf("%s Release %s is older than the installed %s; refused.", removedWhat, v, cur),
			ReconnectHow(cur, opt.CP, opt.CAFile))
	}
	if older(v, cur) {
		// The update reads the disk for the downgrade too, but only after this yes: a refusal then
		// would come once the person had agreed to connect the machine again.
		if err := s.readsDisk(ErrDowngrade, m, "the downgrade"); err != nil {
			var r *Refusal
			if !errors.As(err, &r) {
				return err
			}
			return refuse(ErrDowngrade, fmt.Sprintf("%s Release %s is older than the installed %s, and %s; refused.", removedWhat, v, cur, r.What),
				ReconnectHow(cur, opt.CP, opt.CAFile))
		}
	}
	how := ReconnectHow(v, opt.CP, opt.CAFile)
	if !in.Prompt.Interactive() {
		return refuse(ErrRevoked, removedWhat+" There is no terminal here to ask whether to connect it again.", how)
	}
	if in.insideLem(s.ctx) {
		return refuse(ErrRevoked, removedWhat+" Connecting it again closes Lem's terminals, and this command runs in one.",
			"In a terminal outside Lem, run:\n\n    "+InstallLine(v, opt.CP, opt.CAFile)+"\n")
	}
	q := removedWhat
	if s.terminalsOpen() {
		q += " Any terminals still open in Lem on it may close."
	}
	confirm := in.Prompt.ConfirmDefaultYes
	if in.Locked != nil && in.Locked() {
		// The control plane alone says that a machine was removed, so this could be its way past the
		// lock: the lock goes only at the word of somebody who read that it does.
		q += " Lock is on here. It will be off once this machine is connected again, unless you add it from a browser that has Lock."
		confirm = in.Prompt.Confirm
	}
	yes, err := confirm(q + " Connect it again as a new machine?")
	if err != nil {
		return err
	}
	if !yes {
		return refuse(ErrRevoked, "This machine stays removed from your Lem account.", how)
	}
	s.reconnect = true
	if strings.HasPrefix(s.rec.Result, removedResult) {
		s.rec.Result = ""
		return s.save()
	}
	return nil
}

func older(v, than string) bool {
	a, aerr := release.ParseVersion(v)
	b, berr := release.ParseVersion(than)
	return aerr == nil && berr == nil && a.Compare(b) < 0
}

// Unknown counts as open.
func (s *session) terminalsOpen() bool {
	units := []string{s.in.Layout.holderUnit()}
	if s.tmuxUnitOurs() {
		units = append(units, s.in.Layout.tmuxUnit())
	}
	for _, u := range units {
		if st, err := s.in.Systemd.Show(s.ctx, u); err != nil || st.MainPID > 0 || st.ActiveState == "active" {
			return true
		}
	}
	return false
}

// setAside stops what runs on the old state and renames it. Until the rename the record of the removal
// is in place, so a run killed anywhere before it asks again; after it, the machine is one not enrolled.
func (s *session) setAside(cp string) error {
	in, l := s.in, s.in.Layout
	if cp == "" {
		var err error
		if cp, err = in.enrolledTo(); err != nil {
			return fmt.Errorf("install: reading which control plane this machine was enrolled to (pass --cp to name it): %w", err)
		}
	}
	if cp != "" {
		if err := s.lib.writeAtomic(reconnectName, []byte(cp+"\n"), 0o600); err != nil {
			return err
		}
	}
	if err := in.step("control plane kept"); err != nil {
		return err
	}
	if l.darwin() && !s.engineWasOff {
		// A plist in place is started at the next login, which is for an enrolled machine. One that is
		// kept (the person changed it) would read as turned off in Login Items once its job is booted
		// out: the marker says it was not.
		if err := MarkStoppedItself(l); err != nil {
			return err
		}
		s.unplace(plistEngine)
		if err := in.step("engine plist removed"); err != nil {
			return err
		}
	}
	units := []string{l.engineUnit()}
	if s.legacyPresent() {
		units = append(units, l.legacyEngineUnit())
	}
	for _, u := range units {
		if err := in.Systemd.DisableNow(s.ctx, u); err != nil {
			in.say("note: stopping %s: %v", u, err)
		}
		if err := s.gone(u); err != nil {
			return err
		}
	}
	// The shells of the removed machine are not handed to whoever the new one belongs to.
	in.stopHolder(s.ctx)
	if err := s.gone(l.holderUnit()); err != nil {
		return err
	}
	if err := in.step("old engine stopped"); err != nil {
		return err
	}
	if err := in.purge(true); err != nil {
		return err
	}
	return in.step("state set aside")
}

func (s *session) gone(unit string) error {
	st, err := s.in.Systemd.Show(s.ctx, unit)
	// launchd starts a job that is still loaded again, whether or not it runs now.
	if err == nil && (st.MainPID > 0 || st.ActiveState == "active" || st.ActiveState == "activating" ||
		s.in.Layout.darwin() && st.LoadState == "loaded") {
		err = fmt.Errorf("it is still there (%s, pid %d)", st.ActiveState, st.MainPID)
	}
	if err != nil {
		return fmt.Errorf("install: %s could not be stopped, so the old state directory stays in place: %w", unit, err)
	}
	return nil
}

// ReconnectTo is the control plane kept for a machine that is to be connected again, "" when none is.
// One that is there and cannot be read is an error: the default would be someone else's.
func ReconnectTo(l Layout) (string, error) {
	lib, err := openDir(l.Lib())
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer lib.close()
	b, ok, err := lib.readFile(reconnectName, 4<<10)
	if err == nil && !ok {
		return "", nil
	}
	cp := strings.TrimSpace(string(b))
	if err == nil && cp == "" {
		err = errors.New("it is empty")
	}
	if err != nil {
		return "", refuse(ErrLayout, fmt.Sprintf("%s names the control plane this machine was on, and cannot be read: %v", lib.join(reconnectName), err),
			"name the control plane with --cp https://<control plane>")
	}
	return cp, nil
}

// ForgetReconnect is for a machine enrolled without the installer.
func ForgetReconnect(l Layout) error {
	if err := os.Remove(filepath.Join(l.Lib(), reconnectName)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (s *session) forgetReconnect() {
	if _, ok, _ := s.lib.readFile(reconnectName, 4<<10); !ok {
		return
	}
	if err := s.lib.unlink(reconnectName); err != nil {
		s.in.say("note: could not remove %s: %v", s.lib.join(reconnectName), err)
	}
}
