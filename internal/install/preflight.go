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
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// facts is what preflight found and the rest of the run uses.
type facts struct {
	tmux string // absolute path, version >= 3.2, rendered into both units
}

// preflight checks the machine and changes nothing (ADR-0005 §6.3). cp is
// the control plane the caller will enrol to ("" when not enrolling).
func (in *Installer) preflight(ctx context.Context, cp string) (*facts, error) {
	if in.EUID == 0 {
		return nil, refuse(ErrRoot, "lem install refuses to run as root: Lem installs for one user, in that user's home",
			"run it as the user who will own the machine, without sudo")
	}
	if err := in.Layout.check(); err != nil {
		return nil, err
	}
	if in.Layout.darwin() {
		return in.preflightDarwin(ctx, cp)
	}
	state, err := in.Systemd.IsSystemRunning(ctx)
	if err != nil || state == "" || state == "offline" || state == "unknown" {
		return nil, refuse(ErrNoUserManager, fmt.Sprintf("no systemd user manager answers (systemctl --user is-system-running: %q)", state),
			"Lem needs systemd --user (log in through a normal session; on WSL2 enable systemd in /etc/wsl.conf). Containers without one are not supported")
	}
	if !isSocket(filepath.Join(in.Layout.RuntimeDir, "systemd", "private")) || in.Layout.RuntimeDir == "" {
		return nil, refuse(ErrNoUserManager, "XDG_RUNTIME_DIR/systemd/private does not exist, so this shell is not in a session of the user manager",
			"log in through a normal session (or `machinectl shell`), so that XDG_RUNTIME_DIR is set")
	}
	menv, err := in.Systemd.Environment(ctx)
	if err != nil {
		return nil, refuse(ErrNoUserManager, "systemctl --user show-environment failed: "+err.Error(), "")
	}
	if err := compareEnv(LayoutFrom(in.Env), LayoutFrom(menv)); err != nil {
		return nil, err
	}
	if err := in.checkLocalFS(); err != nil {
		return nil, err
	}
	f := &facts{}
	if f.tmux, err = in.findTmux(ctx); err != nil {
		return nil, err
	}
	in.nameCheck(menv["PATH"])
	if err := in.checkControlPlane(cp); err != nil {
		return nil, err
	}
	return f, nil
}

// checkControlPlane refuses enrolling to cp a machine enrolled elsewhere.
func (in *Installer) checkControlPlane(cp string) error {
	if cp != "" {
		have, err := in.enrolledTo()
		if err != nil {
			return err
		}
		if have != "" && have != cp {
			return refuse(ErrOtherControlPlane, fmt.Sprintf("this machine is enrolled to %s, not %s", have, cp),
				"to change control plane: stop the agent, rename the state directory aside, run lem enroll --cp <new>, then start it (ADR-0005 §7)")
		}
	}
	return nil
}

// noGUILogin is ADR-0008 §6.3's rule, said where it refuses.
const noGUILogin = "Lem on macOS runs as LaunchAgents in your GUI login session (gui/<uid>), and this user has none: " +
	"it runs while you are logged in to this Mac (a locked screen is fine), and not after a logout or a reboot until you log in again"

// preflightDarwin is preflight on macOS (ADR-0008 §6.7 step 1): the
// gui/<uid> domain exists (the user is logged in to the GUI, whatever
// session this shell is); launchd's HOME and XDG view agrees with this
// shell's; local file systems (getfsstat); tmux 3.2 or later; the socket
// path fits sun_path; the name check; the control plane.
func (in *Installer) preflightDarwin(ctx context.Context, cp string) (*facts, error) {
	state, err := in.Systemd.IsSystemRunning(ctx)
	if err != nil || state != launchdRunning {
		why := "launchctl print gui/<uid> failed"
		if err != nil {
			why += ": " + err.Error()
		}
		return nil, refuse(ErrNoUserManager, "no GUI login session for this user ("+why+")",
			noGUILogin+". Log in to this Mac at its screen (or turn on automatic login, ADR-0008 §6.3), then rerun; over SSH it works while you are also logged in at the screen")
	}
	menv, err := in.Systemd.Environment(ctx)
	if err != nil {
		return nil, refuse(ErrNoUserManager, "reading launchd's environment failed: "+err.Error(), "")
	}
	if err := compareEnvDarwin(LayoutFrom(in.Env), LayoutFrom(menv)); err != nil {
		return nil, err
	}
	if err := in.checkLocalFS(); err != nil {
		return nil, err
	}
	if n := len(in.Layout.TmuxSock()); n > maxSockPath {
		return nil, refuse(ErrLayout, fmt.Sprintf("the terminal server's socket %s is %d bytes, more than macOS allows (%d)", in.Layout.TmuxSock(), n, maxSockPath),
			"Lem needs a shorter home directory path on macOS")
	}
	f := &facts{}
	if f.tmux, err = in.findTmux(ctx); err != nil {
		return nil, err
	}
	in.nameCheck(menv["PATH"])
	if err := in.checkControlPlane(cp); err != nil {
		return nil, err
	}
	return f, nil
}

// compareEnvDarwin is compareEnv against what launchd gives a LaunchAgent:
// HOME from the account and no XDG variable unless launchctl setenv set
// one, so a shell that sets XDG_STATE_HOME or XDG_CONFIG_HOME is refused.
func compareEnvDarwin(shell, launchd Layout) error {
	err := compareEnv(shell, launchd)
	var r *Refusal
	if !errors.As(err, &r) {
		return err
	}
	return refuse(ErrEnvironment, strings.Replace(r.What, "the systemd user manager", "launchd (what a LaunchAgent gets)", 1),
		"on macOS Lem uses the XDG defaults under your home: unset XDG_CONFIG_HOME, XDG_STATE_HOME, XDG_DATA_HOME and XDG_CACHE_HOME for Lem (in your shell profile), and rerun")
}

func isSocket(p string) bool {
	fi, err := os.Lstat(p)
	return err == nil && fi.Mode()&os.ModeSocket != 0
}

// compareEnv stops on any difference between the shell's and the
// manager's HOME and XDG directories: enroll and the unit must open the
// same state directory (§6.3).
func compareEnv(shell, manager Layout) error {
	var diffs []string
	for _, c := range []struct{ name, a, b string }{
		{"HOME", shell.Home, manager.Home},
		{"XDG_CONFIG_HOME", shell.ConfigHome, manager.ConfigHome},
		{"XDG_STATE_HOME", shell.StateHome, manager.StateHome},
		{"XDG_DATA_HOME", shell.DataHome, manager.DataHome},
		{"XDG_CACHE_HOME", shell.CacheHome, manager.CacheHome},
		{"XDG_RUNTIME_DIR", shell.RuntimeDir, manager.RuntimeDir},
	} {
		if c.a != c.b {
			diffs = append(diffs, fmt.Sprintf("%s: shell %q, user manager %q", c.name, c.a, c.b))
		}
	}
	if len(diffs) == 0 {
		return nil
	}
	return refuse(ErrEnvironment, "the shell and the systemd user manager see different directories:\n  "+strings.Join(diffs, "\n  "),
		"make them agree (set them in ~/.config/environment.d/ or unset them in your shell profile), log in again, and rerun")
}

// networkFS are file-system types (from /proc/self/mountinfo) on which a
// home may be shared between hosts (§6.3, Q11).
var networkFS = regexp.MustCompile(`^(nfs[0-9]*|cifs|smb3?|smbfs|afs|ceph|glusterfs|lustre|gpfs|beegfs|ocfs2|gfs2|9p|fuse\.(sshfs|rclone|s3fs|gcsfuse|glusterfs|cephfs|davfs2?|smbnetfs|curlftpfs))$`)

// checkLocalFS refuses a network file system under HOME or any directory
// the installer writes or the agent keeps state in (S-9).
func (in *Installer) checkLocalFS() error {
	mi, err := in.Host.Mountinfo()
	if err != nil {
		return fmt.Errorf("install: reading mountinfo: %w", err)
	}
	mounts := parseMountinfo(mi)
	for _, p := range []string{in.Layout.Home, in.Layout.Lib(), in.Layout.BinDir(), in.Layout.ConfigHome, in.Layout.UnitDir(), in.Layout.ConfDir(), in.Layout.StateDir()} {
		real := existingReal(p)
		network := networkFS
		if in.Layout.darwin() {
			network = darwinNetworkFS
		}
		if fs := fsTypeOf(mounts, real); network.MatchString(fs) {
			return refuse(ErrNetworkHome, fmt.Sprintf("%s is on a network file system (%s); hosts sharing it would share one machine identity and one installation", p, fs),
				"Lem supports only a local home directory for now (ADR-0005 Q11)")
		}
	}
	return nil
}

// existingReal resolves p, or its nearest existing parent, to a real path.
func existingReal(p string) string {
	for q := p; ; q = filepath.Dir(q) {
		if r, err := filepath.EvalSymlinks(q); err == nil {
			rest, _ := filepath.Rel(q, p)
			return filepath.Join(r, rest)
		}
		if q == "/" || q == "." {
			return p
		}
	}
}

type mount struct{ point, fstype string }

// parseMountinfo reads mount points (octal-escaped) and file-system types.
func parseMountinfo(b []byte) []mount {
	var out []mount
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		sep := -1
		for i, x := range f {
			if x == "-" {
				sep = i
				break
			}
		}
		if len(f) < 5 || sep < 0 || sep+1 >= len(f) {
			continue
		}
		out = append(out, mount{point: unescapeMount(f[4]), fstype: f[sep+1]})
	}
	return out
}

func unescapeMount(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// fsTypeOf is the type of the mount with the longest mount point holding p
// (the last one listed wins a tie: it is mounted over the others).
func fsTypeOf(mounts []mount, p string) string {
	best, fs := -1, ""
	for _, m := range mounts {
		if isUnder(p, m.point) && len(m.point) >= best {
			best, fs = len(m.point), m.fstype
		}
	}
	return fs
}

// lookPath finds an executable name on a PATH value (absolute entries only).
func lookPath(name, path string) string {
	for _, d := range filepath.SplitList(path) {
		if !filepath.IsAbs(d) {
			continue
		}
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0 {
			return p
		}
	}
	return ""
}

var tmuxVersionRE = regexp.MustCompile(`([0-9]+)\.([0-9]+)`)

// findTmux resolves tmux once to an absolute path and checks >= 3.2 by
// running that path (§6.3, ADR-0004 §11).
func (in *Installer) findTmux(ctx context.Context) (string, error) {
	hint := in.packageHint("tmux")
	p := lookPath("tmux", in.Env["PATH"])
	if p == "" {
		return "", refuse(ErrTmux, "tmux is not installed (Lem's terminals need tmux 3.2 or later)", hint)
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
		return "", refuse(ErrTmux, fmt.Sprintf("%s is tmux %s.%s; Lem needs 3.2 or later", p, m[1], m[2]), hint)
	}
	return p, nil
}

// packageHint is the distribution's command to install pkg.
func (in *Installer) packageHint(pkg string) string {
	if in.Layout.darwin() {
		return "install it with Homebrew: brew install " + pkg + " (then rerun; Homebrew's bin directory must be on your PATH)"
	}
	osr, _ := in.Host.OSRelease()
	ids := ""
	for _, l := range strings.Split(string(osr), "\n") {
		if v, ok := strings.CutPrefix(l, "ID="); ok {
			ids += " " + strings.Trim(v, `"`)
		}
		if v, ok := strings.CutPrefix(l, "ID_LIKE="); ok {
			ids += " " + strings.Trim(v, `"`)
		}
	}
	for _, c := range []struct{ id, cmd string }{
		{"debian", "sudo apt install " + pkg}, {"ubuntu", "sudo apt install " + pkg},
		{"fedora", "sudo dnf install " + pkg}, {"rhel", "sudo dnf install " + pkg},
		{"arch", "sudo pacman -S " + pkg}, {"suse", "sudo zypper install " + pkg},
		{"alpine", "sudo apk add " + pkg},
	} {
		for _, id := range strings.Fields(ids) {
			if id == c.id || strings.HasPrefix(id, c.id) {
				return "install it with: " + c.cmd + " (then rerun)"
			}
		}
	}
	return "install " + pkg + " 3.2 or later with your distribution's package manager, then rerun"
}

// nameCheck warns when another lem is on the shell's or the manager's PATH
// (the Lem editor ships one): units use absolute paths, but a user typing
// lem gets whichever comes first (§6.3, Q12).
func (in *Installer) nameCheck(managerPath string) {
	ours := in.Layout.BinDir()
	manager := "the user manager"
	if in.Layout.darwin() {
		manager = "launchd"
	}
	for _, c := range []struct{ who, path string }{{"your shell", in.Env["PATH"]}, {manager, managerPath}} {
		first := lookPath("lem", c.path)
		if first == "" || filepath.Dir(first) == ours {
			continue
		}
		in.say("warning: on %s's PATH, `lem` is %s, not Lem's %s. Lem's units use absolute paths, but typing lem runs that one (the Lem editor installs a lem too).",
			c.who, first, filepath.Join(ours, "lem"))
	}
}

// pathNote is said last, after an install: when ~/.local/bin is not on the
// invoking shell's PATH, `lem` is not found in that shell, so it gives the
// absolute path and the exact line that makes `lem` work there. (Many
// distributions' ~/.profile add ~/.local/bin at the next login once it
// exists; the installer never edits shell profiles.)
func (in *Installer) pathNote() {
	ours := in.Layout.BinDir()
	if strings.Contains(":"+in.Env["PATH"]+":", ":"+ours+":") {
		return
	}
	in.say("note: %s is not on this shell's PATH, so `lem` is not found here yet. Run it as %s, or run:\n\n    export PATH=\"%s:$PATH\"\n",
		ours, filepath.Join(ours, "lem"), ours)
}

// insideLemDarwin: a shell in a Lem terminal is a pane of the Lem tmux
// server, and tmux sets TMUX to "<socket>,<server pid>,<session>" in every
// pane. Process ancestry (ADR-0008 §6.1) is phase 2, with the detached
// re-run it serves; until then this only lets uninstall refuse to run
// where it would end its own terminal half-way.
func (in *Installer) insideLemDarwin() bool {
	sock, _, ok := strings.Cut(in.Env["TMUX"], ",")
	return ok && filepath.Clean(sock) == in.Layout.TmuxSock()
}

// insideLem reports whether this process runs in lem-tmux.service or
// lem-agent.service (a command typed in a Lem terminal), §6.7.
func (in *Installer) insideLem() bool {
	if in.Layout.darwin() {
		return in.insideLemDarwin()
	}
	b, err := in.Host.SelfCgroup()
	if err != nil {
		return false
	}
	for _, l := range strings.Split(string(b), "\n") {
		_, path, ok := strings.Cut(l, "::")
		if !ok {
			if i := strings.LastIndexByte(l, ':'); i >= 0 {
				path = l[i+1:]
			}
		}
		for _, part := range strings.Split(path, "/") {
			if part == unitTmux || part == unitAgent {
				return true
			}
		}
	}
	return false
}
