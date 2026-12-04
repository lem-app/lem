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
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// templates reads version v's units/ as it was written (each file's hash
// recorded), the signed data any binary renders (§8.1).
func (s *session) templates(v string) (map[string][]byte, error) {
	vd, err := s.lib.sub(v)
	if err != nil {
		return nil, err
	}
	defer vd.close()
	ud, err := vd.sub("units")
	if err != nil {
		return nil, err
	}
	defer ud.close()
	out := map[string][]byte{}
	for _, n := range s.in.Layout.templateNames() {
		b, ok, err := ud.readFile(n, 1<<20)
		if err != nil {
			return nil, err
		}
		if !ok || !s.rec.hasHash(ud.join(n), sum(b)) {
			return nil, refuse(ErrNotOurs, fmt.Sprintf("%s is missing or changed since it was installed", ud.join(n)), "reinstall with lem install --from DIR")
		}
		out[n] = b
	}
	return out, nil
}

// renderAll renders the three templates with lem at lemBin.
func renderAll(tmpls map[string][]byte, lemBin, tmux string) (map[string][]byte, error) {
	out := map[string][]byte{}
	for _, n := range templateNames {
		b, err := render(n, tmpls[n], renderValues{LemBin: lemBin, TmuxBin: tmux})
		if err != nil {
			return nil, err
		}
		out[n] = b
	}
	return out, nil
}

// renderUnits renders version v's templates for this machine: on Linux
// with lem at lemBin; on macOS the plists (ADR-0008 §6.2), whose engine
// always runs V/lem itself (launchd reports the path it was given, so the
// health check needs the version in it), with the socket, tmux.conf and
// the engine's log at their fixed places.
func (s *session) renderUnits(tmpls map[string][]byte, v, lemBin, tmux string) (map[string][]byte, error) {
	l := s.in.Layout
	if !l.darwin() {
		return renderAll(tmpls, lemBin, tmux)
	}
	vals := plistValues{
		LemBin: filepath.Join(s.lib.path, v, "lem"), TmuxBin: tmux,
		TmuxSock: l.TmuxSock(), TmuxConf: filepath.Join(l.ConfDir(), tmuxConf), EngineLog: l.EngineLog(),
	}
	out := map[string][]byte{}
	for _, n := range darwinTemplateNames {
		b, err := renderPlist(n, tmpls[n], vals)
		if err != nil {
			return nil, err
		}
		out[n] = b
	}
	return out, nil
}

// verifyPlists is verifyUnits on macOS: the rendered plists under their
// real names in the scratch directory, plutil -lint on both (through
// Systemd.Verify), then the Go check of each (checkPlist).
func (s *session) verifyPlists(st *staging, v, tmux string) error {
	tmpls, err := s.templates(v)
	if err != nil {
		return err
	}
	r, err := s.renderUnits(tmpls, v, "", tmux)
	if err != nil {
		return err
	}
	if err := st.d.mkdir("render"); err != nil {
		return err
	}
	rd, err := st.d.sub("render")
	if err != nil {
		return err
	}
	defer rd.close()
	var paths []string
	for _, n := range []string{plistTmux, plistEngine} {
		if err := rd.writeAtomic(n, r[n], 0o600); err != nil {
			return err
		}
		paths = append(paths, rd.join(n))
	}
	verr := s.in.Systemd.Verify(s.ctx, "", paths)
	if verr == nil {
		for _, n := range []string{plistTmux, plistEngine} {
			if verr = checkPlist(n, r[n]); verr != nil {
				break
			}
		}
	}
	if verr != nil {
		return refuse(ErrVerify, fmt.Sprintf("version %s's LaunchAgents do not verify: %v", v, verr),
			"nothing was changed; stay on the installed version and report it")
	}
	return nil
}

// verifyUnits renders version v's units into a scratch directory under
// their real names and runs systemd-analyze --user verify on both together
// (§8.6), before anything is switched; a refusal changes nothing. The
// scratch copy runs V/lem, which exists, where the placed copy runs
// current/lem, which does not point at V yet: verify checks that the
// executable exists.
func (s *session) verifyUnits(st *staging, v, tmux string) error {
	if s.in.Layout.darwin() {
		return s.verifyPlists(st, v, tmux)
	}
	tmpls, err := s.templates(v)
	if err != nil {
		return err
	}
	r, err := renderAll(tmpls, filepath.Join(s.lib.path, v, "lem"), tmux)
	if err != nil {
		return err
	}
	if _, err := renderAll(tmpls, s.in.Layout.CurrentBin(), tmux); err != nil {
		return err
	}
	if err := st.d.mkdir("render"); err != nil {
		return err
	}
	rd, err := st.d.sub("render")
	if err != nil {
		return err
	}
	defer rd.close()
	var paths []string
	for _, n := range []string{unitTmux, unitEngine} {
		if err := rd.writeAtomic(n, r[n], 0o600); err != nil {
			return err
		}
		paths = append(paths, rd.join(n))
	}
	// The verifier's own runtime directory, empty and private: never the
	// user manager's (systemd 249 rebinds $XDG_RUNTIME_DIR/systemd/private,
	// cutting the running user manager off). Removed by name afterwards.
	if err := rd.mkdir(verifyRuntime); err != nil {
		return err
	}
	verr := s.in.Systemd.Verify(s.ctx, rd.join(verifyRuntime), paths)
	if err := removeVerifyRuntime(rd); err != nil {
		return err
	}
	if verr != nil {
		return refuse(ErrVerify, fmt.Sprintf("systemd-analyze --user verify refused version %s's units: %v", v, verr),
			"nothing was changed; stay on the installed version and report it")
	}
	return nil
}

// verifyRuntime is the verifier's runtime directory inside render/.
const verifyRuntime = "runtime"

// removeVerifyRuntime removes, by name only, what systemd-analyze --user
// verify leaves in its runtime directory (systemd/, and systemd/private as
// a socket on systemd 249 and on RHEL 9's 252), then the directory itself.
// Anything else in it is left, and so is the directory.
func removeVerifyRuntime(rd *dir) error {
	rt, err := rd.sub(verifyRuntime)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer rt.close()
	if sd, err := rt.sub("systemd"); err == nil {
		if st, ok, _ := sd.lstat("private"); ok && st.Mode&unix.S_IFMT == unix.S_IFSOCK {
			if err := sd.unlink("private"); err != nil {
				sd.close()
				return err
			}
		}
		sd.close()
		_, _ = rt.rmdir("systemd")
	}
	_, _ = rd.rmdir(verifyRuntime)
	return nil
}

// placed says which of the three files changed on disk.
type placed map[string]bool

func (p placed) any() bool {
	return p[unitEngine] || p[unitTmux] || p[tmuxConf] || p[plistEngine] || p[plistTmux]
}

// terminalsPending: a changed lem-tmux.service (gg.lem.tmux.plist) or
// tmux.conf is placed but the running server is left alone (§8.5).
func (p placed) terminalsPending() bool { return p[unitTmux] || p[tmuxConf] || p[plistTmux] }

// placeUnits renders version v's templates for this machine (current/lem,
// the resolved tmux) and puts them in place: the two units in
// $XDG_CONFIG_HOME/systemd/user, tmux.conf in $XDG_CONFIG_HOME/lem. A file
// that is ours (a recorded hash, or the rendering of the version being
// replaced) is replaced; a user-edited one is reported and kept unless
// force. The caller runs daemon-reload.
func (s *session) placeUnits(v, tmux, otherVersion string, force bool) (placed, error) {
	tmpls, err := s.templates(v)
	if err != nil {
		return nil, err
	}
	r, err := s.renderUnits(tmpls, v, s.in.Layout.CurrentBin(), tmux)
	if err != nil {
		return nil, err
	}
	alsoOurs := map[string]bool{}
	if otherVersion != "" && otherVersion != v {
		if ot, err := s.templates(otherVersion); err == nil {
			if or, err := s.renderUnits(ot, otherVersion, s.in.Layout.CurrentBin(), tmux); err == nil {
				for _, b := range or {
					alsoOurs[sum(b)] = true
				}
			}
		}
	}
	mode := keep
	if force {
		mode = replace
	}
	unitDir, err := s.dirAt(s.in.Layout.UnitDir())
	if err != nil {
		return nil, err
	}
	defer unitDir.close()
	confDir, err := s.dirAt(s.in.Layout.ConfDir())
	if err != nil {
		return nil, err
	}
	defer confDir.close()
	out := placed{}
	names := s.in.Layout.templateNames()
	if s.in.Layout.darwin() {
		// The engine's plist is placed by startEngine, once the machine is
		// enrolled: on macOS a placed plist is an enabled one, which launchd
		// starts at the next login (review macos-installer-1, S2), where on
		// Linux the engine unit is placed but enabled only then.
		names = []string{plistTmux, tmuxConf}
		if s.enginePlistPlaced() {
			// Once placed it is re-rendered with the rest: it names V/lem,
			// so an update or a rollback changes it (ADR-0008 §6.7).
			names = []string{plistTmux, plistEngine, tmuxConf}
		}
	}
	for _, n := range names {
		d := unitDir
		if n == tmuxConf {
			d = confDir
		}
		changed, err := s.put(d, n, r[n], 0o644, mode, alsoOurs)
		if err != nil {
			return nil, err
		}
		out[n] = changed
	}
	return out, nil
}

// placeEnginePlist renders version v's gg.lem.engine.plist and puts it in
// ~/Library/LaunchAgents (macOS only): the step that enables the engine,
// taken once the machine is enrolled. It reports whether it wrote.
func (s *session) placeEnginePlist(v, tmux string) (bool, error) {
	tmpls, err := s.templates(v)
	if err != nil {
		return false, err
	}
	r, err := s.renderUnits(tmpls, v, "", tmux)
	if err != nil {
		return false, err
	}
	d, err := s.dirAt(s.in.Layout.UnitDir())
	if err != nil {
		return false, err
	}
	defer d.close()
	return s.put(d, plistEngine, r[plistEngine], 0o644, keep, nil)
}

// unplace removes a LaunchAgent plist this installer wrote (its recorded
// hash only), after a failure that must not leave it to the next login.
func (s *session) unplace(name string) {
	d, err := openDir(s.in.Layout.UnitDir())
	if err != nil {
		return
	}
	defer d.close()
	if _, err := s.removeOurs(d, name); err != nil {
		s.in.say("note: could not remove %s: %v", d.join(name), err)
	}
}

// diff is a small line diff for reporting a user-edited file.
func diff(a, b []byte) string {
	x, y := strings.Split(string(a), "\n"), strings.Split(string(b), "\n")
	if len(x) > 400 || len(y) > 400 {
		return "  (too long to show)"
	}
	// Longest common subsequence table.
	lcs := make([][]int, len(x)+1)
	for i := range lcs {
		lcs[i] = make([]int, len(y)+1)
	}
	for i := len(x) - 1; i >= 0; i-- {
		for j := len(y) - 1; j >= 0; j-- {
			if x[i] == y[j] {
				lcs[i][j] = lcs[i+1][j+1] + 1
			} else {
				lcs[i][j] = max(lcs[i+1][j], lcs[i][j+1])
			}
		}
	}
	var out strings.Builder
	i, j := 0, 0
	for i < len(x) || j < len(y) {
		switch {
		case i < len(x) && j < len(y) && x[i] == y[j]:
			i, j = i+1, j+1
		case j < len(y) && (i == len(x) || lcs[i][j+1] >= lcs[i+1][j]):
			fmt.Fprintf(&out, "  + %s\n", y[j])
			j++
		default:
			fmt.Fprintf(&out, "  - %s\n", x[i])
			i++
		}
	}
	return strings.TrimRight(out.String(), "\n")
}
