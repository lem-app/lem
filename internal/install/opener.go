// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

const (
	// OpenerName is lem under the name by which a program has a web page opened.
	OpenerName = "lem-open"
	// XDGOpen is the name the programs of a Linux desktop open anything by.
	XDGOpen = "xdg-open"
)

// Opener is a path that stays while versions come and go.
func (l Layout) Opener() string { return filepath.Join(l.Lib(), OpenerName) }

// PlaceOpener has Opener name self, the binary of the engine that runs, and on Linux, where the
// machine has no xdg-open, xdg-open in ~/.local/bin name Opener. It is the engine's to do as it
// starts and not the installer's: an update is made by the version before. It names the version
// and not the current one: after a rollback to a version that knows nothing of it, what a program
// then calls is still a lem that does. pathEnv is where the engine's user finds programs. A self
// that is not an installed version places nothing.
func PlaceOpener(l Layout, self, pathEnv string) error {
	// The service manager starts the engine by way of "current", and macOS says so.
	self, err := filepath.EvalSymlinks(self)
	if err != nil {
		return err
	}
	target := filepath.Join(filepath.Base(filepath.Dir(self)), "lem")
	if !openerTarget(target) || !sameFile(self, filepath.Join(l.Lib(), target)) {
		return nil
	}
	lib, err := openDir(l.Lib())
	if err != nil {
		return err
	}
	defer lib.close()
	cur, there, err := lib.readlink(OpenerName)
	if err != nil {
		return err
	}
	if there && !openerTarget(cur) {
		return refuse(ErrNotOurs, l.Opener()+" is a symlink to "+cur+", which Lem did not make", "move it aside, then restart Lem Engine")
	}
	if cur != target {
		if err := lib.symlink(OpenerName, target); err != nil {
			return err
		}
	}
	if l.darwin() {
		return nil
	}
	return l.placeXDGOpen(self, pathEnv)
}

func openerTarget(target string) bool {
	return filepath.Base(target) == "lem" && release.IsVersionDir(filepath.Dir(target))
}

// The machine's own xdg-open is never stood in front of: one that came later has ours go.
func (l Layout) placeXDGOpen(self, pathEnv string) error {
	bin, err := openDir(l.BinDir())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer bin.close()
	// The engine's PATH is the service manager's, which may lack what the user's shell adds.
	dirs := append(filepath.SplitList(pathEnv), l.BinDir(), filepath.Join(l.Home, "bin"), filepath.Join(l.Home, ".nix-profile/bin"),
		"/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin", "/run/current-system/sw/bin")
	other := FindXDGOpen(self, dirs) != ""
	switch ours := l.oursXDGOpen(bin); {
	case ours && other:
		return bin.unlink(XDGOpen)
	case !ours && !other:
		// Fails on anything of that name, unlike every way that replaces.
		err := unix.Symlinkat(l.Opener(), bin.fd(), XDGOpen)
		if errors.Is(err, unix.EEXIST) {
			return nil
		}
		return err
	}
	return nil
}

func (l Layout) oursXDGOpen(bin *dir) bool {
	cur, there, err := bin.readlink(XDGOpen)
	return err == nil && there && cur == l.Opener()
}

// FindXDGOpen is the first xdg-open of dirs that is not self, "" for none.
func FindXDGOpen(self string, dirs []string) string {
	for _, d := range dirs {
		p := filepath.Join(d, XDGOpen)
		if fi, err := os.Stat(p); filepath.IsAbs(d) && err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o111 != 0 && !sameFile(self, p) {
			return p
		}
	}
	return ""
}

func sameFile(a, b string) bool {
	x, err1 := os.Stat(a)
	y, err2 := os.Stat(b)
	return err1 == nil && err2 == nil && os.SameFile(x, y)
}

// removeOpener takes out what PlaceOpener made and nothing else of those names.
func (l Layout) removeOpener(lib *dir) error {
	if bin, err := openDir(l.BinDir()); err == nil {
		defer bin.close()
		if l.oursXDGOpen(bin) {
			if err := bin.unlink(XDGOpen); err != nil {
				return err
			}
		}
	}
	if cur, there, err := lib.readlink(OpenerName); err == nil && there && openerTarget(cur) {
		return lib.unlink(OpenerName)
	}
	return nil
}
