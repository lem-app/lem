// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

const (
	hostedCP    = "https://app.lem.gg"
	askAgain    = "This machine was removed from your Lem account. Connect it again as a new machine?"
	askClosing  = "This machine was removed from your Lem account. Any terminals still open in Lem on it may close. Connect it again as a new machine?"
	installSh   = "\n    curl -fsSL https://lem.gg/install.sh | sh\n"
	reconnectTo = "reconnect-to"
)

// The owner removed the machine whose key is "old": its engine records that and exits 3, on macOS
// after booting its own job out. An engine with no enrollment exits 1.
func removedBy(t *testing.T, m *installtest.Machine) {
	t.Helper()
	state := m.L.StateDir()
	plant(t, filepath.Join(state, "identity.key"), "old")
	m.Sys.Behave = func(string) installtest.Engine {
		if _, err := os.Stat(filepath.Join(state, "enrollment.json")); err != nil {
			return installtest.Engine{ExitStatus: 1}
		}
		if b, _ := os.ReadFile(filepath.Join(state, "identity.key")); string(b) == "old" {
			return revokedEngine(t, m)
		}
		return installtest.Engine{Connects: true}
	}
}

func revokedEngine(t *testing.T, m *installtest.Machine) installtest.Engine {
	return installtest.Engine{ExitStatus: 3, BootsOut: true, OnStart: func(state string, _ int) {
		if err := os.WriteFile(filepath.Join(state, "revoked"), []byte("revoked by the control plane (4010)\n"), 0o600); err != nil {
			t.Error(err)
		}
		if m.Sys.Launchd {
			if err := install.MarkStoppedItself(m.L); err != nil {
				t.Error(err)
			}
		}
	}}
}

func setAside(t *testing.T, m *installtest.Machine) []string {
	t.Helper()
	d, err := filepath.Glob(filepath.Join(m.L.StateHome, "lem.purged-*"))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func asked(m *installtest.Machine) int {
	n := 0
	for _, q := range m.Prompt.Asked {
		if strings.Contains(q, "Connect it again as a new machine?") {
			n++
		}
	}
	return n
}

type removedCase struct {
	name string
	// An enrolled machine, removed, whose engine has not heard of it; the release to install, and its version.
	setup func(t *testing.T) (m *installtest.Machine, in *install.Installer, from, want string)
	unit  string
}

func removedCases() []removedCase {
	linux := func(old, v string, legacy bool) func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
		return func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
			m := installed(t, old)
			if legacy {
				legacify(t, m, old)
			}
			removedBy(t, m)
			return m, m.Installer(), m.Release(spec(v)), v
		}
	}
	mac := func(old, v string, legacy bool) func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
		return func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
			m, in := macInstalled(t, old)
			if legacy {
				tmuxify(t, m, old)
				legacify(t, m, old)
			}
			removedBy(t, m)
			return m, in, macRelease(m, v), v
		}
	}
	return []removedCase{
		{"linux_same", linux("0.1.0", "0.1.0", false), "lem-engine.service"},
		{"linux_newer", linux("0.1.0", "0.2.0", false), "lem-engine.service"},
		{"linux_legacy", linux("0.1.0", "0.2.0", true), legacyUnit},
		{"mac_same", mac("0.2.0", "0.2.0", false), enginePlist},
		{"mac_newer", mac("0.2.0", "0.3.0", false), enginePlist},
		{"mac_legacy", mac("0.2.0", "0.3.0", true), legacyPlist},
	}
}

// The engine heard of the removal, recorded it and is gone, as it leaves the machine.
func recorded(t *testing.T, m *installtest.Machine, unit string) {
	t.Helper()
	if err := m.Sys.Stop(ctx, unit); err != nil {
		t.Fatal(err)
	}
	plant(t, filepath.Join(m.L.StateDir(), "revoked"), "revoked by the control plane (4010)\n")
	if m.Sys.Launchd {
		if err := install.MarkStoppedItself(m.L); err != nil {
			t.Fatal(err)
		}
	}
	m.Sys.Calls, m.Enroll.Origins = nil, nil
	m.Out.Reset()
}

func connectedAgain(t *testing.T, m *installtest.Machine, want, what string) {
	t.Helper()
	fail := func(format string, args ...any) {
		t.Helper()
		t.Fatalf("%s: %s\nasked %q\ncalls %q\n%s", what, fmt.Sprintf(format, args...), m.Prompt.Asked, m.Sys.Calls, m.Lines())
	}
	oneEngine(t, m, want, what)
	old := setAside(t, m)
	if len(old) != 1 {
		fail("set aside: %v", old)
	}
	for name, content := range map[string]string{"identity.key": "old", "revoked": "revoked by the control plane (4010)\n"} {
		if b, err := os.ReadFile(filepath.Join(old[0], name)); err != nil || string(b) != content {
			fail("the old %s: %q, %v", name, b, err)
		}
		if _, err := os.Lstat(filepath.Join(m.L.StateDir(), name)); err == nil {
			fail("the new machine has the old one's %s", name)
		}
	}
	for _, o := range m.Enroll.Origins {
		if o != cp {
			fail("enrolled to %q", m.Enroll.Origins)
		}
	}
	if _, err := os.Lstat(lib(m, reconnectTo)); err == nil || install.StoppedItself(m.L) {
		fail("left behind: %s or the stopped marker", reconnectTo)
	}
	if strings.Contains(m.Read(".local/lib/lem/install.json"), "removed this machine") {
		fail("install.json still says it was removed")
	}
}

func TestReconnectInOneRun(t *testing.T) {
	for _, known := range []bool{true, false} {
		for _, c := range removedCases() {
			t.Run(fmt.Sprintf("%s_recorded=%v", c.name, known), func(t *testing.T) {
				m, in, from, want := c.setup(t)
				in.DefaultCP = hostedCP
				if known {
					recorded(t, m, c.unit)
				} else {
					// Running or not, its engine is started in this run and hears of it there.
					if strings.HasSuffix(c.name, "same") {
						if err := m.Sys.DisableNow(ctx, c.unit); err != nil {
							t.Fatal(err)
						}
						if m.Sys.Launchd { // its job gone, but not turned off
							if err := install.MarkStoppedItself(m.L); err != nil {
								t.Fatal(err)
							}
						}
					}
					m.Enroll.Origins = nil
				}
				m.Prompt.Tty = true
				if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
					t.Fatalf("%v\n%s", err, m.Lines())
				}
				connectedAgain(t, m, want, c.name)
				if asked(m) != 1 || len(m.Enroll.Origins) != 1 {
					t.Fatalf("asked %q, enrolled to %q", m.Prompt.Asked, m.Enroll.Origins)
				}
				if c.name != "mac_legacy" && !slices.Contains(m.Prompt.Asked, askAgain) {
					t.Fatalf("asked %q", m.Prompt.Asked)
				}
			})
		}
	}
}

func TestReconnectRefusedChangesNothing(t *testing.T) {
	for _, tty := range []bool{true, false} {
		for _, c := range removedCases() {
			t.Run(fmt.Sprintf("%s_tty=%v", c.name, tty), func(t *testing.T) {
				m, in, from, _ := c.setup(t)
				recorded(t, m, c.unit)
				m.Prompt.Tty, m.Prompt.Answers = tty, []bool{false}
				before := m.Snapshot()
				err := in.Install(ctx, install.InstallOptions{From: from})
				if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), installSh) {
					t.Fatalf("%v\n%s", err, m.Lines())
				}
				if tty != (asked(m) == 1) || strings.Contains(err.Error(), "no terminal") == tty {
					t.Fatalf("asked %q: %v", m.Prompt.Asked, err)
				}
				if !maps.Equal(before, m.Snapshot()) || len(m.Enroll.Origins) != 0 || len(m.Sys.Calls) != 0 {
					t.Fatalf("something changed: enrolled to %q, calls %q", m.Enroll.Origins, m.Sys.Calls)
				}
			})
		}
	}
	// The command printed keeps the control plane asked for.
	m := installed(t, "0.1.0")
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	const other = "https://other.example"
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: other})
	if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), "install.sh | sh -s -- --cp "+other+"\n") {
		t.Fatalf("%v", err)
	}
	// A removed machine may go to another control plane.
	m.Prompt.Tty = true
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: other}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !slices.Equal(m.Enroll.Origins, []string{other}) || m.Sys.Running() != "0.1.0" {
		t.Fatalf("enrolled to %q, running %q", m.Enroll.Origins, m.Sys.Running())
	}
}

// A control plane that says "removed" must not get past the lock on an empty answer.
func TestReconnectSaysThatLockWillBeOff(t *testing.T) {
	for _, c := range removedCases() {
		for _, tty := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s_tty=%v", c.name, tty), func(t *testing.T) {
				m, in, from, want := c.setup(t)
				recorded(t, m, c.unit)
				m.Prompt.Tty, m.Locked = tty, true
				before := m.Snapshot()
				err := in.Install(ctx, install.InstallOptions{From: from})
				if !errors.Is(err, install.ErrRevoked) || !maps.Equal(before, m.Snapshot()) || len(m.Enroll.Origins) != 0 {
					t.Fatalf("no answer connected it again: %v, enrolled to %q", err, m.Enroll.Origins)
				}
				if !tty {
					if asked(m) != 0 {
						t.Fatalf("asked %q", m.Prompt.Asked)
					}
					return
				}
				if q := strings.Join(m.Prompt.Asked, ""); !strings.Contains(q, "Lock is on here. It will be off") {
					t.Fatalf("asked %q", q)
				}
				m.Prompt.Answers = []bool{true}
				if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
					t.Fatalf("%v\n%s", err, m.Lines())
				}
				connectedAgain(t, m, want, "after a yes")
			})
		}
	}
	m := installed(t, "0.1.0")
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	m.Prompt.Tty = true
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); err != nil {
		t.Fatal(err)
	}
	if q := strings.Join(m.Prompt.Asked, ""); strings.Contains(q, "Lock is on") {
		t.Fatalf("with Lock off it asked %q", q)
	}
}

// Only the engine's own record is a removal.
func TestReconnectNotOfferedForAnotherFailure(t *testing.T) {
	for _, c := range removedCases() {
		for what, e := range map[string]installtest.Engine{
			"status 3 without the record": {ExitStatus: 3},
			"status 3, its job gone":      {ExitStatus: 3, BootsOut: true},
			"a crash":                     {ExitStatus: 1},
			"a crash loop":                {CrashLoop: true},
			"no control plane":            {Connects: false},
		} {
			t.Run(c.name+" "+what, func(t *testing.T) {
				m, in, from, _ := c.setup(t)
				if err := m.Sys.Stop(ctx, c.unit); err != nil {
					t.Fatal(err)
				}
				m.Sys.Behave = behave(func(string) installtest.Engine { return e })
				m.Prompt.Tty, m.Enroll.Origins = true, nil
				_ = in.Install(ctx, install.InstallOptions{From: from})
				if asked(m) != 0 || len(setAside(t, m)) != 0 || len(m.Enroll.Origins) != 0 || m.Read(".local/state/lem/identity.key") != "old" {
					t.Fatalf("asked %q, set aside %v, enrolled to %q\n%s", m.Prompt.Asked, setAside(t, m), m.Enroll.Origins, m.Lines())
				}
			})
		}
	}
}

func TestReconnectAsksOnceInARun(t *testing.T) {
	for _, c := range removedCases() {
		t.Run(c.name, func(t *testing.T) {
			m, in, from, _ := c.setup(t)
			recorded(t, m, c.unit)
			m.Sys.Behave = func(string) installtest.Engine { return revokedEngine(t, m) }
			m.Prompt.Tty = true
			if err := in.Install(ctx, install.InstallOptions{From: from}); !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), installSh) {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			if asked(m) != 1 || len(setAside(t, m)) != 1 || len(m.Enroll.Origins) != 1 {
				t.Fatalf("asked %q, set aside %v, enrolled to %q", m.Prompt.Asked, setAside(t, m), m.Enroll.Origins)
			}
		})
	}
}

// Wherever a run is killed, the next one ends with the machine connected, on its own control plane,
// and the old state set aside once.
func TestReconnectKilledRuns(t *testing.T) {
	for _, known := range []bool{true, false} {
		for _, c := range removedCases() {
			t.Run(fmt.Sprintf("%s_recorded=%v", c.name, known), func(t *testing.T) {
				for k := 1; ; k++ {
					m, in, from, want := c.setup(t)
					in.DefaultCP = hostedCP
					if known {
						recorded(t, m, c.unit)
					} else if strings.HasSuffix(c.name, "same") {
						return // covered by the recorded one: the engine is all that starts
					}
					m.Prompt.Tty, m.Enroll.Origins = true, nil
					var seen []string
					install.SetHook(in, killAfter(k, &seen))
					err := in.Install(ctx, install.InstallOptions{From: from})
					if len(seen) < k {
						if err != nil || !slices.Contains(seen, "state set aside") {
							t.Fatalf("uninterrupted: %v, steps %q", err, seen)
						}
						return
					}
					what := fmt.Sprintf("k=%d, killed after %q", k, seen[k-1])
					if err == nil || !strings.Contains(err.Error(), "killed after") {
						t.Fatalf("%s: %v", what, err)
					}
					install.SetHook(in, nil)
					if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
						t.Fatalf("%s: the next run: %v\n%s", what, err, m.Lines())
					}
					connectedAgain(t, m, want, what)
				}
			})
		}
	}
}

// Refused or failed after the old state went aside: the command printed, and the bare install line
// too, go on with the machine's own control plane.
func TestReconnectEnrollmentFails(t *testing.T) {
	for _, bare := range []bool{true, false} {
		for _, e := range []error{install.ErrEnrollmentNeedsTerminal, errors.New("connection refused")} {
			m := installed(t, "0.1.0")
			removedBy(t, m)
			recorded(t, m, "lem-engine.service")
			m.Prompt.Tty = true
			in := m.Installer()
			in.DefaultCP, in.Enroll = hostedCP, failingEnroller{e}
			from := m.Release(spec("0.2.0"))
			err := in.Install(ctx, install.InstallOptions{From: from})
			if err == nil || !strings.Contains(err.Error(), m.L.CurrentBin()+" install --from "+from+" --cp "+cp+"\n") {
				t.Fatalf("%v: %v", e, err)
			}
			if m.Sys.Running() != "" {
				t.Fatal("an engine runs with no enrollment")
			}
			in = m.Installer()
			in.DefaultCP = hostedCP
			opt := install.InstallOptions{From: from}
			if !bare {
				opt.CP = cp
			}
			if err := in.Install(ctx, opt); err != nil {
				t.Fatalf("%v, again: %v\n%s", e, err, m.Lines())
			}
			connectedAgain(t, m, "0.2.0", e.Error())
			if asked(m) != 1 {
				t.Fatalf("asked %q", m.Prompt.Asked)
			}
		}
	}
}

func TestReconnectClosesTheOldTerminals(t *testing.T) {
	for _, c := range removedCases() {
		holder := "lem-pty-holder.service"
		if strings.HasPrefix(c.name, "mac") {
			holder = "gg.lem.holder.plist"
		}
		t.Run(c.name, func(t *testing.T) {
			m, in, from, want := c.setup(t)
			recorded(t, m, c.unit)
			m.Sys.StartHolder()
			m.Prompt.Tty = true
			m.Sys.Unstoppable = map[string]bool{holder: true}
			err := in.Install(ctx, install.InstallOptions{From: from})
			if err == nil || !strings.Contains(err.Error(), "could not be stopped") || len(setAside(t, m)) != 0 || len(m.Enroll.Origins) != 0 {
				t.Fatalf("a holder that stays: %v, enrolled to %q\n%s", err, m.Enroll.Origins, m.Lines())
			}
			if !slices.Contains(m.Prompt.Asked, askClosing) {
				t.Fatalf("asked %q", m.Prompt.Asked)
			}
			m.Sys.Unstoppable = nil
			if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			connectedAgain(t, m, want, c.name)
			if m.Sys.PID(holder) != 0 {
				t.Fatal("the removed machine's holder still runs")
			}
		})
	}
	m := installed(t, "0.1.0")
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	m.Prompt.Tty = true
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-pty-holder.service\n"
	before := m.Snapshot()
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))})
	if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), "In a terminal outside Lem") || asked(m) != 0 || !maps.Equal(before, m.Snapshot()) {
		t.Fatalf("from a terminal of Lem: %v", err)
	}
}

func TestMacReconnectLeavesLoginItemsOff(t *testing.T) {
	for _, v := range []string{"0.2.0", "0.3.0"} {
		m, in := macInstalled(t, "0.2.0")
		removedBy(t, m)
		recorded(t, m, enginePlist)
		if err := install.ClearStoppedItself(m.L); err != nil { // so it was the person who turned it off
			t.Fatal(err)
		}
		m.Prompt.Tty = true
		if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, v)}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		engineLeftOff(t, m, v)
		if len(setAside(t, m)) != 1 || !slices.Equal(m.Enroll.Origins, []string{cp}) {
			t.Fatalf("not connected again: %q", m.Enroll.Origins)
		}
	}
}

// A rollback cut short, and the machine removed since.
func TestReconnectAfterAnInterruptedRollback(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	in := m.Installer()
	install.SetHook(in, func(step string) error {
		if step == "switched back" {
			return errors.New("killed")
		}
		return nil
	})
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err == nil {
		t.Fatal("not killed")
	}
	removedBy(t, m)
	m.Prompt.Tty, m.Enroll.Origins = true, nil
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	connectedAgain(t, m, "0.2.0", "after the rollback")
}

func TestRemovedIsToldTheInstallLine(t *testing.T) {
	m := installed(t, "0.1.0")
	removedBy(t, m)
	m.Prompt.Tty = true
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), installSh) {
		t.Fatalf("lem update: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil || !strings.Contains(m.Lines(), installSh) {
		t.Fatalf("lem update, nothing newer: %v\n%s", err, m.Lines())
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), NoEnroll: true}); !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), installSh) {
		t.Fatalf("--no-enroll: %v", err)
	}
	if asked(m) != 0 || len(setAside(t, m)) != 0 {
		t.Fatalf("asked %q", m.Prompt.Asked)
	}
	plant(t, lib(m, reconnectTo), cp+"\n")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(m.L.Lib()); err == nil {
		t.Fatalf("uninstall left the library:\n%s", m.Lines())
	}
}

// A plist in place is started at the next login: none is, until the machine is enrolled again. One
// the person changed is kept, and is not taken for an engine turned off in Login Items.
func TestMacReconnectPlist(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	removedBy(t, m)
	recorded(t, m, enginePlist)
	m.Prompt.Tty = true
	in.Enroll = failingEnroller{errors.New("enroll: the browser's answer did not check out against this line; nothing was enrolled")}
	from := macRelease(m, "0.2.0")
	if err := in.Install(ctx, install.InstallOptions{From: from}); !errors.Is(err, install.ErrEnrollFailed) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Read("Library/LaunchAgents/"+enginePlist) != "" {
		t.Fatal("the engine of a machine that is not enrolled would start at the next login")
	}

	m, in = macInstalled(t, "0.2.0")
	removedBy(t, m)
	recorded(t, m, enginePlist)
	p := filepath.Join(m.L.UnitDir(), enginePlist)
	changed := m.Read("Library/LaunchAgents/"+enginePlist) + "<!-- mine -->\n"
	if err := os.WriteFile(p, []byte(changed), 0o644); err != nil {
		t.Fatal(err)
	}
	m.Prompt.Tty = true
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	connectedAgain(t, m, "0.2.0", "a changed plist")
	if m.Read("Library/LaunchAgents/"+enginePlist) != changed {
		t.Fatal("the changed plist was replaced")
	}
}

// The removal is on disk and the engine from before v0.1.4 is still loaded: killed anywhere, the next
// run does not take the new engine for one turned off in Login Items.
func TestMacReconnectLegacyStillLoaded(t *testing.T) {
	for k := 1; ; k++ {
		m, in := macInstalled(t, "0.2.0")
		legacify(t, m, "0.2.0")
		removedBy(t, m)
		plant(t, filepath.Join(m.L.StateDir(), "revoked"), "revoked by the control plane (4010)\n")
		m.Prompt.Tty, m.Enroll.Origins = true, nil
		from := macRelease(m, "0.3.0")
		var seen []string
		install.SetHook(in, killAfter(k, &seen))
		err := in.Install(ctx, install.InstallOptions{From: from})
		if len(seen) < k {
			if err != nil {
				t.Fatalf("uninterrupted: %v\n%s", err, m.Lines())
			}
			return
		}
		what := fmt.Sprintf("k=%d, killed after %q", k, seen[k-1])
		install.SetHook(in, nil)
		if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
			t.Fatalf("%s: the next run: %v\n%s", what, err, m.Lines())
		}
		connectedAgain(t, m, "0.3.0", what)
	}
}

// The new version fails, and the old one's engine is the one that hears of the removal: this run does
// not go on as if the new version were in place. The next one asks.
func TestReconnectNotAfterAFailedUpdate(t *testing.T) {
	m := installed(t, "0.1.0")
	plant(t, filepath.Join(m.L.StateDir(), "identity.key"), "old")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.2.0" {
			return installtest.Engine{CrashLoop: true}
		}
		return revokedEngine(t, m)
	})
	m.Prompt.Tty, m.Enroll.Origins = true, nil
	from := m.Release(spec("0.2.0"))
	err := m.Installer().Install(ctx, install.InstallOptions{From: from})
	if !errors.Is(err, install.ErrRevoked) || asked(m) != 0 || len(setAside(t, m)) != 0 || link(t, lib(m, "current")) != "0.1.0" {
		t.Fatalf("%v, asked %q\n%s", err, m.Prompt.Asked, m.Lines())
	}
	removedBy(t, m)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	connectedAgain(t, m, "0.2.0", "after the failed update")
}

// The install line takes the latest stable release, which a candidate refuses: a candidate is named.
func TestReconnectOnACandidate(t *testing.T) {
	const rc = "0.3.0-rc.2"
	named := "install.sh | sh -s -- --version v" + rc
	setup := func() *installtest.Machine {
		m := installed(t, rc)
		removedBy(t, m)
		return m
	}
	m := setup()
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0-rc.3"))}); !errors.Is(err, install.ErrRevoked) ||
		!strings.Contains(err.Error(), "install.sh | sh -s -- --version v0.3.0-rc.3\n") {
		t.Fatalf("lem update: %v", err)
	}
	m = setup()
	recorded(t, m, "lem-engine.service")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec(rc))}); err != nil || !strings.Contains(m.Lines(), named+"\n") {
		t.Fatalf("lem update, nothing newer: %v\n%s", err, m.Lines())
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, caPEM(t), 0o600); err != nil {
		t.Fatal(err)
	}
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec(rc)), CP: cp, CAFile: ca})
	if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), named+" --cp "+cp+" --ca-file "+ca+"\n") {
		t.Fatalf("no terminal: %v", err)
	}
	err = m.Installer().Install(ctx, install.InstallOptions{From: lib(m, ".staging-0123456789abcdef01234567")})
	if err == nil || !strings.Contains(err.Error(), named+"\n") {
		t.Fatalf("the staging directory gone: %v", err)
	}
	// What the bare line would install, from a terminal: refused before anything is asked.
	m.Prompt.Tty = true
	before := m.Snapshot()
	err = m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0"))})
	if !errors.Is(err, install.ErrDowngrade) || !strings.Contains(err.Error(), named+"\n") || asked(m) != 0 || !maps.Equal(before, m.Snapshot()) {
		t.Fatalf("an older release: %v, asked %q", err, m.Prompt.Asked)
	}
}

// A control plane that was kept and cannot be read is not the default one.
func TestReconnectKeptControlPlaneUnreadable(t *testing.T) {
	for what, spoil := range map[string]func(p string) error{
		"a symlink": func(p string) error { return os.Symlink("elsewhere", p) },
		"too large": func(p string) error { return os.WriteFile(p, make([]byte, 8<<10), 0o600) },
		"no access": func(p string) error { return os.WriteFile(p, []byte(cp), 0) },
		"empty":     func(p string) error { return os.WriteFile(p, nil, 0o600) },
	} {
		m := installed(t, "0.1.0")
		if err := os.RemoveAll(m.L.StateDir()); err != nil {
			t.Fatal(err)
		}
		if err := spoil(lib(m, reconnectTo)); err != nil {
			t.Fatal(err)
		}
		m.Enroll.Origins = nil
		in := m.Installer()
		in.DefaultCP = hostedCP
		from := m.Release(spec("0.1.0"))
		if err := in.Install(ctx, install.InstallOptions{From: from}); err == nil || !strings.Contains(err.Error(), "--cp") || len(m.Enroll.Origins) != 0 {
			t.Fatalf("%s: %v, enrolled to %q", what, err, m.Enroll.Origins)
		}
		if err := in.Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil || !slices.Equal(m.Enroll.Origins, []string{cp}) {
			t.Fatalf("%s, with --cp: %v, enrolled to %q", what, err, m.Enroll.Origins)
		}
	}
}

// The reconnect line is run from wherever the person is: a CA file typed as a relative path is
// printed absolute.
func TestReconnectCAFileAbsolute(t *testing.T) {
	m := installed(t, "0.1.0")
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	dir := filepath.Join(t.TempDir(), "my certs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ca.pem"), caPEM(t), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp, CAFile: "ca.pem"})
	want := " --ca-file '" + filepath.Join(dir, "ca.pem") + "'\n"
	if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), want) {
		t.Fatalf("want %q in: %v", want, err)
	}
}

// The printed path names the file that was read: ".." after a symlinked folder is the kernel's, not
// a cleaned path's.
func TestReconnectCAFileThroughASymlink(t *testing.T) {
	m := installed(t, "0.1.0")
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "real", "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("real", "sub"), filepath.Join(dir, "certs")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "real", "ca.pem"), caPEM(t), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp, CAFile: "certs/../ca.pem"})
	want := " --ca-file " + dir + "/certs/../ca.pem\n"
	if !errors.Is(err, install.ErrRevoked) || !strings.Contains(err.Error(), want) {
		t.Fatalf("want %q in: %v", want, err)
	}
}

// With --allow-downgrade, a release that cannot read the files on disk is refused before the person
// is asked to connect the machine again, not after the yes.
func TestReconnectDowngradeReadsTheDiskFirst(t *testing.T) {
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.3.0"))}); err != nil {
		t.Fatal(err)
	}
	m.StateSchema(2)
	removedBy(t, m)
	recorded(t, m, "lem-engine.service")
	before := m.Snapshot()
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true, true}
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp, AllowDowngrade: true})
	if !errors.Is(err, install.ErrDowngrade) || !strings.Contains(err.Error(), "does not read") ||
		!strings.Contains(err.Error(), "install.sh | sh -s -- --cp "+cp+"\n") {
		t.Fatalf("a downgrade onto a release that cannot read the disk: %v, asked %q", err, m.Prompt.Asked)
	}
	if asked(m) != 0 || !maps.Equal(before, m.Snapshot()) {
		t.Fatalf("asked %q before refusing, or changed the installation", m.Prompt.Asked)
	}
}
