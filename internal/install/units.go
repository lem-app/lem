// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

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
	for _, n := range s.templateNames(v) {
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

func renderAll(tmpls map[string][]byte, lemBin, tmux string) (map[string][]byte, error) {
	out := map[string][]byte{}
	for n, t := range tmpls {
		b, err := render(n, t, renderValues{LemBin: lemBin, TmuxBin: tmux})
		if err != nil {
			return nil, err
		}
		out[n] = b
	}
	return out, nil
}

// launchd reports the path it was given, so the health check needs the version in it.
func (s *session) renderUnits(tmpls map[string][]byte, v, lemBin string) (map[string][]byte, error) {
	tmux, err := s.tmuxFor(v)
	if err != nil {
		return nil, err
	}
	l := s.in.Layout
	if !l.darwin() {
		return renderAll(tmpls, lemBin, tmux)
	}
	vals := plistValues{LemBin: filepath.Join(s.lib.path, v, "lem"), EngineLog: l.EngineLog()}
	if tmux != "" {
		vals.TmuxBin, vals.TmuxSock, vals.TmuxConf = tmux, l.TmuxSock(), filepath.Join(l.ConfDir(), tmuxConf)
	}
	out := map[string][]byte{}
	for n, t := range tmpls {
		b, err := renderPlist(n, t, vals)
		if err != nil {
			return nil, err
		}
		out[n] = b
	}
	return out, nil
}

// The units a version places, in the order they are verified.
func unitNames(r map[string][]byte) []string {
	var out []string
	for _, n := range []string{unitTmux, unitEngine, plistTmux, plistEngine} {
		if _, ok := r[n]; ok {
			out = append(out, n)
		}
	}
	return out
}

func (s *session) verifyPlists(st *staging, v string) error {
	tmpls, err := s.templates(v)
	if err != nil {
		return err
	}
	r, err := s.renderUnits(tmpls, v, "")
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
	for _, n := range unitNames(r) {
		if err := rd.writeAtomic(n, r[n], 0o600); err != nil {
			return err
		}
		paths = append(paths, rd.join(n))
	}
	verr := s.in.Systemd.Verify(s.ctx, "", paths)
	if verr == nil {
		for _, n := range unitNames(r) {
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

// The scratch copy runs V/lem, which exists; verify checks the executable exists, and
// current/lem does not point at V yet.
func (s *session) verifyUnits(st *staging, v string) error {
	if s.in.Layout.darwin() {
		return s.verifyPlists(st, v)
	}
	tmpls, err := s.templates(v)
	if err != nil {
		return err
	}
	r, err := s.renderUnits(tmpls, v, filepath.Join(s.lib.path, v, "lem"))
	if err != nil {
		return err
	}
	if _, err := s.renderUnits(tmpls, v, s.in.Layout.CurrentBin()); err != nil {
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
	for _, n := range unitNames(r) {
		if err := rd.writeAtomic(n, r[n], 0o600); err != nil {
			return err
		}
		paths = append(paths, rd.join(n))
	}
	// Never the user manager's runtime directory: systemd 249 rebinds
	// $XDG_RUNTIME_DIR/systemd/private, cutting the running user manager off.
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

const verifyRuntime = "runtime"

// By name only; anything else is left, and with it the directory.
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

type placed map[string]bool

func (p placed) any() bool {
	return p[unitEngine] || p[unitTmux] || p[tmuxConf] || p[plistEngine] || p[plistTmux]
}

func (s *session) placeUnits(v, otherVersion string, force bool) (placed, error) {
	tmpls, err := s.templates(v)
	if err != nil {
		return nil, err
	}
	r, err := s.renderUnits(tmpls, v, s.in.Layout.CurrentBin())
	if err != nil {
		return nil, err
	}
	alsoOurs := map[string]bool{}
	if otherVersion != "" && otherVersion != v {
		if ot, err := s.templates(otherVersion); err == nil {
			if or, err := s.renderUnits(ot, otherVersion, s.in.Layout.CurrentBin()); err == nil {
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
	var confDir *dir
	if _, ok := r[tmuxConf]; ok {
		if confDir, err = s.dirAt(s.in.Layout.ConfDir()); err != nil {
			return nil, err
		}
		defer confDir.close()
	}
	out := placed{}
	names := s.templateNames(v)
	if s.in.Layout.darwin() {
		// On macOS a placed plist is an enabled one, started at the next login, so the engine's waits for
		// enrollment.
		names = slices.DeleteFunc(slices.Clone(names), func(n string) bool { return n == plistEngine && !s.enginePlistPlaced() })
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

func (s *session) placeEnginePlist(v string) (bool, error) {
	tmpls, err := s.templates(v)
	if err != nil {
		return false, err
	}
	r, err := s.renderUnits(tmpls, v, "")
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

func diff(a, b []byte) string {
	x, y := strings.Split(string(a), "\n"), strings.Split(string(b), "\n")
	if len(x) > 400 || len(y) > 400 {
		return "  (too long to show)"
	}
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
