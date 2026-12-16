// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

const (
	holderUnit  = "lem-pty-holder.service"
	holderPlist = "gg.lem.holder.plist"
)

// What a holder leaves in its directory: the lock it held, and the socket of one that was
// killed. With held, the lock is still a running holder's.
func holderDir(t *testing.T, m *installtest.Machine, held bool) string {
	t.Helper()
	d := m.L.HolderDir()
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := os.OpenFile(filepath.Join(d, "holder.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lock.Close() })
	if held {
		if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			t.Fatal(err)
		}
	}
	ln, err := net.Listen("unix", filepath.Join(d, "holder.sock"))
	if err != nil {
		t.Fatal(err)
	}
	// The file is to stay, as after a kill.
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	return d
}

// The engine started the holder, so no record names it: uninstall stops it all the same,
// after the engine that would start the next one, and leaves nothing of it.
func TestUninstallStopsAndRemovesTheHolder(t *testing.T) {
	m := installed(t, "0.1.0")
	pid := m.Sys.StartHolder()
	d := holderDir(t, m, false)
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	i, j := lastIndex(m.Sys.Calls, "disable --now lem-engine.service"), lastIndex(m.Sys.Calls, "stop "+holderUnit)
	if i < 0 || j < i {
		t.Fatalf("the holder was not stopped after the engine: %v", m.Sys.Calls)
	}
	if m.Sys.PID(holderUnit) != 0 {
		t.Errorf("the holder (pid %d) still runs", pid)
	}
	if _, err := os.Lstat(d); !os.IsNotExist(err) {
		t.Errorf("the holder's directory is left: %v\n%s", err, m.Lines())
	}
	if !strings.Contains(m.Lines(), "stops the terminal holder") {
		t.Errorf("the warning does not say the holder ends:\n%s", m.Lines())
	}

	// No holder: nothing is asked of the service manager about one.
	m = installed(t, "0.1.0")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if m.Sys.Contains("stop " + holderUnit) {
		t.Errorf("a holder that is not there was stopped: %v", m.Sys.Calls)
	}
}

func TestMacUninstallStopsAndRemovesTheHolder(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	m.Sys.StartHolder()
	d := holderDir(t, m, false)
	for _, n := range []string{holderPlist, holderPlist + ".new"} {
		plant(t, filepath.Join(d, n), "<plist/>")
	}
	if d != filepath.Join(m.L.Lib(), "run", "holder") {
		t.Fatalf("the holder's directory is %s", d)
	}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	i, j := lastIndex(m.Sys.Calls, "disable --now gg.lem.engine.plist"), lastIndex(m.Sys.Calls, "stop "+holderPlist)
	if i < 0 || j < i {
		t.Fatalf("the holder's job was not booted out after the engine's: %v", m.Sys.Calls)
	}
	if _, err := os.Lstat(m.L.Lib()); !os.IsNotExist(err) {
		t.Errorf("the library is left, with the holder's directory in it: %v\n%s", err, m.Lines())
	}
}

// What the holder did not make stays, and so does everything while a holder still runs.
func TestUninstallKeepsWhatIsNotTheHolders(t *testing.T) {
	t.Run("a holder still runs", func(t *testing.T) {
		m := installed(t, "0.1.0")
		d := holderDir(t, m, true)
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatal(err)
		}
		for _, n := range []string{"holder.lock", "holder.sock"} {
			if _, err := os.Lstat(filepath.Join(d, n)); err != nil {
				t.Errorf("%s of a running holder was removed: %v", n, err)
			}
		}
		if !strings.Contains(m.Lines(), "a terminal holder still runs") || !strings.Contains(m.Lines(), "systemctl --user stop "+holderUnit) {
			t.Errorf("output:\n%s", m.Lines())
		}
	})
	t.Run("a file of the user's", func(t *testing.T) {
		m := installed(t, "0.1.0")
		d := holderDir(t, m, false)
		plant(t, filepath.Join(d, "notes.txt"), "mine")
		if err := os.Remove(filepath.Join(d, "holder.sock")); err != nil {
			t.Fatal(err)
		}
		plant(t, filepath.Join(d, "holder.sock"), "not a socket")
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatal(err)
		}
		for _, n := range []string{"notes.txt", "holder.sock"} {
			if _, err := os.Lstat(filepath.Join(d, n)); err != nil {
				t.Errorf("%s was removed: %v", n, err)
			}
		}
		if !strings.Contains(m.Lines(), "it holds files the holder did not make") {
			t.Errorf("output:\n%s", m.Lines())
		}
	})
	t.Run("a directory open to others", func(t *testing.T) {
		m := installed(t, "0.1.0")
		d := holderDir(t, m, false)
		if err := os.Chmod(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(filepath.Join(d, "holder.sock")); err != nil {
			t.Errorf("a socket in a directory that is not the holder's was removed: %v", err)
		}
	})
	t.Run("a symlink for the directory", func(t *testing.T) {
		m := installed(t, "0.1.0")
		real := holderDir(t, m, false)
		moved := real + ".real"
		if err := os.Rename(real, moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(moved, real); err != nil {
			t.Fatal(err)
		}
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(filepath.Join(moved, "holder.sock")); err != nil {
			t.Errorf("a symlink was followed to remove a socket: %v", err)
		}
	})
}

// A command typed in a terminal the holder runs is inside Lem: stopping the holder would end
// the command half-way, so it continues outside.
func TestInsideAHolderTerminalReRuns(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Sys.StartHolder()
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/" + holderUnit + "\n"
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.Sys.Transient) != 1 || !slices.Equal(m.Sys.Transient[0][1:], []string{"uninstall", "--yes"}) {
		t.Fatalf("transient %v", m.Sys.Transient)
	}
	if m.Sys.Contains("stop "+holderUnit) || m.Sys.PID(holderUnit) == 0 {
		t.Fatalf("the in-terminal process stopped the holder: %v", m.Sys.Calls)
	}

	mm, in := macInstalled(t, "0.2.0")
	pid := mm.Sys.StartHolder()
	mm.Host.Parents = []int{4242, pid}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if len(mm.Sys.Transient) != 1 || mm.Sys.PID(holderPlist) != pid {
		t.Fatalf("macOS: transient %v, holder pid %d", mm.Sys.Transient, mm.Sys.PID(holderPlist))
	}
}

// An update and a rollback leave the holder as it is: neither asks the service manager
// anything that could end it, and the rollback says it is still there.
func TestUpdateAndRollbackLeaveTheHolder(t *testing.T) {
	m := installed(t, "0.1.0")
	pid := m.Sys.StartHolder()
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if strings.Contains(m.Lines(), "terminal holder") {
		t.Errorf("an update spoke of the holder:\n%s", m.Lines())
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	for _, c := range m.Sys.Calls {
		if strings.Contains(c, holderUnit) {
			t.Errorf("the service manager was asked %q", c)
		}
	}
	if m.Sys.PID(holderUnit) != pid {
		t.Errorf("the holder's pid went from %d to %d", pid, m.Sys.PID(holderUnit))
	}
	if !strings.Contains(m.Lines(), "The terminal holder (pid "+itoa(pid)+") was left running") ||
		!strings.Contains(m.Lines(), "systemctl --user stop "+holderUnit) {
		t.Errorf("the rollback does not say the holder runs on:\n%s", m.Lines())
	}

	// With no holder a rollback has nothing to say of one.
	m = installed(t, "0.1.0")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(m.Lines(), "terminal holder") {
		t.Errorf("a rollback with no holder spoke of one:\n%s", m.Lines())
	}
}

func TestMacStatusShowsTheHolder(t *testing.T) {
	m, _ := macInstalled(t, "0.2.0")
	lines := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n")
	for _, want := range []string{"gg.lem.holder: not loaded (the engine starts it)", "terminal holder log: " + filepath.Join(m.Home, ".local/state/lem/holder.log")} {
		if !strings.Contains(lines, want) {
			t.Errorf("status lacks %q:\n%s", want, lines)
		}
	}
	if strings.Contains(lines, "gg.lem.holder: not loaded: off in Login Items") {
		t.Errorf("a holder that is not loaded reads as turned off:\n%s", lines)
	}
	pid := m.Sys.StartHolder()
	if lines := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n"); !strings.Contains(lines, "gg.lem.holder: running, pid "+itoa(pid)) {
		t.Errorf("status:\n%s", lines)
	}
}
