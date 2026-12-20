// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"slices"
	"strconv"
	"strings"
)

// What preflight found that later steps use; nothing yet.
type facts struct{}

// preflightNew is the preflight of a version that is about to be put in: what it needs of the
// machine is looked at too. Not for a rollback, which may be to a version that needs less.
func (in *Installer) preflightNew(ctx context.Context, cp string) (*facts, error) {
	f, err := in.preflight(ctx, cp)
	if err != nil {
		return nil, err
	}
	if !in.Layout.darwin() {
		if err := in.checkKernel(); err != nil {
			return nil, err
		}
	}
	return f, nil
}

var kernelRelease = regexp.MustCompile(`^([0-9]{1,4})\.([0-9]{1,4})([^0-9]|$)`)

// The terminals' other ends are opened with TIOCGPTPEER, which is in Linux since 4.13: on an
// older kernel Lem would run and no terminal would open.
func (in *Installer) checkKernel() error {
	b, err := in.Host.KernelRelease()
	if err != nil {
		return fmt.Errorf("install: reading the kernel's version: %w", err)
	}
	have := strings.TrimSpace(string(b))
	m := kernelRelease.FindStringSubmatch(have)
	if m == nil {
		return refuse(ErrKernel, fmt.Sprintf("Lem needs Linux 4.13 or later, and this kernel's version is not understood: %q", have), "")
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	if major < 4 || major == 4 && minor < 13 {
		return refuse(ErrKernel, fmt.Sprintf("Lem needs Linux 4.13 or later; this kernel is %s", have),
			"update the kernel (a newer release of the distribution has one), restart the machine, then rerun")
	}
	return nil
}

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
	in.nameCheck(menv["PATH"])
	if err := in.checkControlPlane(cp); err != nil {
		return nil, err
	}
	return &facts{}, nil
}

func (in *Installer) checkControlPlane(cp string) error {
	// A removed machine is enrolled nowhere: connected again, it may go to another control plane.
	if cp != "" && !in.revokedOnDisk() {
		have, err := in.enrolledTo()
		if err != nil {
			return err
		}
		if have != "" && have != cp {
			return refuse(ErrOtherControlPlane, fmt.Sprintf("this machine is enrolled to %s, not %s", have, cp),
				"to change control plane: stop the engine, rename the state directory aside, run lem enroll --cp <new>, then start it")
		}
	}
	return nil
}

const noGUILogin = "Lem on macOS runs as LaunchAgents in your GUI login session (gui/<uid>), and this user has none: " +
	"it runs while you are logged in to this Mac (a locked screen is fine), and not after a logout or a reboot until you log in again"

func (in *Installer) preflightDarwin(ctx context.Context, cp string) (*facts, error) {
	state, err := in.Systemd.IsSystemRunning(ctx)
	if err != nil || state != launchdRunning {
		why := "launchctl print gui/<uid> failed"
		if err != nil {
			why += ": " + err.Error()
		}
		return nil, refuse(ErrNoUserManager, "no GUI login session for this user ("+why+")",
			noGUILogin+". Log in to this Mac at its screen (or turn on automatic login), then rerun; over SSH it works while you are also logged in at the screen")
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
	if n := len(in.Layout.HolderSock()); n > maxHolderSockPath {
		return nil, refuse(ErrLayout, fmt.Sprintf("the terminal holder's socket %s is %d bytes, more than macOS allows (%d)", in.Layout.HolderSock(), n, maxHolderSockPath),
			"Lem needs a shorter home directory path on macOS")
	}
	in.nameCheck(menv["PATH"])
	if err := in.checkControlPlane(cp); err != nil {
		return nil, err
	}
	return &facts{}, nil
}

// launchd gives a LaunchAgent HOME from the account and no XDG variable unless launchctl setenv set one.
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

// enroll and the unit must open the same state directory.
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

var networkFS = regexp.MustCompile(`^(nfs[0-9]*|cifs|smb3?|smbfs|afs|ceph|glusterfs|lustre|gpfs|beegfs|ocfs2|gfs2|9p|fuse\.(sshfs|rclone|s3fs|gcsfuse|glusterfs|cephfs|davfs2?|smbnetfs|curlftpfs))$`)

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
				"Lem supports only a local home directory for now")
		}
	}
	return nil
}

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

// The last one listed wins a tie: it is mounted over the others.
func fsTypeOf(mounts []mount, p string) string {
	best, fs := -1, ""
	for _, m := range mounts {
		if isUnder(p, m.point) && len(m.point) >= best {
			best, fs = len(m.point), m.fstype
		}
	}
	return fs
}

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
	return "install " + pkg + " with your distribution's package manager, then rerun"
}

// The Lem editor ships a lem too.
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

// The installer never edits shell profiles.
func (in *Installer) pathNote() {
	ours := in.Layout.BinDir()
	if strings.Contains(":"+in.Env["PATH"]+":", ":"+ours+":") {
		return
	}
	in.say("note: %s is not on this shell's PATH, so `lem` is not found here yet. Run it as %s, or run:\n\n    export PATH=\"%s:$PATH\"\n",
		ours, filepath.Join(ours, "lem"), ours)
}

func (in *Installer) insideLem(ctx context.Context) bool {
	if in.Layout.darwin() {
		return in.insideLemDarwin(ctx)
	}
	return in.inUnits(unitTmux, unitEngine, legacyUnitEngine, unitHolder)
}

// inUnits: this process's control group is one of the units'.
func (in *Installer) inUnits(units ...string) bool {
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
			if slices.Contains(units, part) {
				return true
			}
		}
	}
	return false
}
