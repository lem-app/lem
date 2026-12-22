// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

// A machine on a release from before lem-release v3 (v0.1.11 and the candidates before the tmux unit
// left) runs lem-tmux.service (macOS: gg.lem.tmux) beside the engine, whose unit names tmux. tmuxify
// turns an installed version into that shape over the fakes.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release/releasetest"
)

const tmuxUnit = "lem-tmux.service"

func tmuxName(m *installtest.Machine) string {
	if m.Sys.Launchd {
		return tmuxPlist
	}
	return tmuxUnit
}

func engineName(m *installtest.Machine) string {
	if m.Sys.Launchd {
		return enginePlist
	}
	return "lem-engine.service"
}

func tmuxify(t *testing.T, m *installtest.Machine, v string) {
	t.Helper()
	var r map[string]any
	b, err := os.ReadFile(lib(m, "install.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	put := func(p string, body []byte) {
		t.Helper()
		if _, err := os.Stat(filepath.Dir(p)); err != nil {
			if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
				t.Fatal(err)
			}
			r["dirs"] = append(r["dirs"].([]any), filepath.Dir(p))
		}
		if err := os.WriteFile(p, body, 0o644); err != nil {
			t.Fatal(err)
		}
		h := sha256.Sum256(body)
		for _, f := range r["files"].([]any) {
			if f := f.(map[string]any); f["path"] == p {
				f["sha256"] = []string{hex.EncodeToString(h[:])}
				return
			}
		}
		r["files"] = append(r["files"].([]any), map[string]any{"path": p, "sha256": []string{hex.EncodeToString(h[:])}})
	}
	man, err := os.ReadFile(lib(m, v+"/lem-release.txt"))
	if err != nil {
		t.Fatal(err)
	}
	old := strings.Replace(string(man), "lem-release v3\n", "lem-release v2\n", 1)
	if old == string(man) {
		t.Fatalf("%s's manifest is not v3", v)
	}
	put(lib(m, v+"/lem-release.txt"), []byte(old))
	tpl := releasetest.TmuxTemplates()
	if m.Sys.Launchd {
		tpl = releasetest.DarwinTmuxTemplates()
	}
	units := lib(m, v+"/units")
	put(filepath.Join(units, engineName(m)), []byte(tpl.Engine))
	put(filepath.Join(units, tmuxName(m)), []byte(tpl.Tmux))
	put(filepath.Join(units, "tmux.conf"), []byte(tpl.Conf))
	var engine, tmux []byte
	if m.Sys.Launchd {
		sock, conf := filepath.Join(m.L.Lib(), "run", "tmux.sock"), filepath.Join(m.L.ConfDir(), "tmux.conf")
		engine = renderOK(install.RenderPlist(enginePlist, []byte(tpl.Engine), lib(m, v+"/lem"), m.Tmux, sock, conf, m.L.EngineLog()))
		tmux = renderOK(install.RenderPlist(tmuxPlist, []byte(tpl.Tmux), lib(m, v+"/lem"), m.Tmux, sock, conf, m.L.EngineLog()))
	} else {
		engine = renderOK(install.Render("lem-engine.service", []byte(tpl.Engine), m.L.CurrentBin(), m.Tmux))
		tmux = renderOK(install.Render(tmuxUnit, []byte(tpl.Tmux), m.L.CurrentBin(), m.Tmux))
	}
	if _, err := os.Stat(filepath.Join(m.L.UnitDir(), engineName(m))); err == nil {
		put(filepath.Join(m.L.UnitDir(), engineName(m)), engine)
	}
	put(filepath.Join(m.L.UnitDir(), tmuxName(m)), tmux)
	put(filepath.Join(m.L.ConfDir(), "tmux.conf"), []byte(tpl.Conf))
	b, _ = json.MarshalIndent(r, "", "  ")
	if err := os.WriteFile(lib(m, "install.json"), append(b, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.Sys.EnableNow(ctx, tmuxName(m)); err != nil {
		t.Fatal(err)
	}
	m.Sys.Calls = nil
	m.Out.Reset()
}

func before(calls []string, a, b string) bool {
	i, j := -1, -1
	for k, c := range calls {
		if c == a && i < 0 {
			i = k
		}
		if c == b {
			j = k
		}
	}
	return i >= 0 && j > i
}

func renderOK(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

// The old server is gone: stopped, its unit file and tmux.conf removed and forgotten.
func tmuxRetired(t *testing.T, m *installtest.Machine) {
	t.Helper()
	n := tmuxName(m)
	if !m.Sys.Contains("disable --now " + n) {
		t.Fatalf("%s was not stopped: %v", n, m.Sys.Calls)
	}
	if st, _ := m.Sys.Show(ctx, n); st.ActiveState == "active" || m.Sys.PID(n) != 0 {
		t.Fatalf("%s still runs: %+v", n, st)
	}
	r := record(t, m)
	for _, p := range []string{filepath.Join(m.L.UnitDir(), n), filepath.Join(m.L.ConfDir(), "tmux.conf")} {
		if _, err := os.Lstat(p); err == nil {
			t.Errorf("%s is left", p)
		}
		if r.has(p) {
			t.Errorf("install.json still names %s", p)
		}
	}
}

// Said before anything changed: before the health check of the new version, and before the stop.
func noticeFirst(t *testing.T, m *installtest.Machine) {
	t.Helper()
	out := m.Lines()
	i := strings.Index(out, "Once the new engine is healthy it is stopped, disabled and removed")
	j := strings.Index(out, "checking that version")
	k := strings.Index(out, "Retiring "+tmuxName(m))
	if i < 0 || j < 0 || k < 0 || i > j || j > k {
		t.Fatalf("the notice is not said first (%d, %d, %d):\n%s", i, j, k, out)
	}
}

func TestTmuxRetiredOnceTheNewEngineIsHealthy(t *testing.T) {
	for name, run := range map[string]func(m *installtest.Machine, from string) error{
		"lem update": func(m *installtest.Machine, from string) error {
			return m.Installer().Update(ctx, install.UpdateOptions{From: from})
		},
		"lem install": func(m *installtest.Machine, from string) error {
			return m.Installer().Install(ctx, install.InstallOptions{From: from})
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			tmuxify(t, m, "0.1.0")
			holder := m.Sys.StartHolder()
			if err := run(m, m.Release(spec("0.2.0"))); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			if m.Sys.Running() != "0.2.0" || link(t, lib(m, "previous")) != "0.1.0" {
				t.Fatalf("running %s previous %s", m.Sys.Running(), link(t, lib(m, "previous")))
			}
			tmuxRetired(t, m)
			noticeFirst(t, m)
			if !before(m.Sys.Calls, "restart lem-engine.service", "disable --now "+tmuxUnit) {
				t.Fatalf("stopped before the new engine ran: %v", m.Sys.Calls)
			}
			if strings.Contains(m.Read(".config/systemd/user/lem-engine.service"), "TMUX") {
				t.Fatal("the new engine unit names tmux")
			}
			if m.Sys.PID("lem-pty-holder.service") != holder {
				t.Fatal("the holder was stopped")
			}
		})
	}
}

// A failed health check rolls back to the old version while its terminal server still runs: untouched.
func TestTmuxKeptByTheAutomaticRollback(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxify(t, m, "0.1.0")
	pid := m.Sys.PID(tmuxUnit)
	unit := m.Read(".config/systemd/user/" + tmuxUnit)
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"}
	})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrUnhealthy) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Sys.Running() != "0.1.0" || link(t, lib(m, "current")) != "0.1.0" {
		t.Fatalf("running %q", m.Sys.Running())
	}
	if m.Sys.Contains("disable --now "+tmuxUnit) || m.Sys.Contains("stop "+tmuxUnit) || m.Sys.Contains("restart "+tmuxUnit) || m.Sys.PID(tmuxUnit) != pid {
		t.Fatalf("the old terminal server was touched: %v", m.Sys.Calls)
	}
	if m.Read(".config/systemd/user/"+tmuxUnit) != unit || m.Read(".config/lem/tmux.conf") == "" {
		t.Fatal("its unit or tmux.conf changed")
	}
	if e := m.Read(".config/systemd/user/lem-engine.service"); !strings.Contains(e, `Environment="LEM_TMUX_BIN=`+m.Tmux+`"`) {
		t.Fatalf("the old engine unit was not rendered again with tmux:\n%s", e)
	}
	if strings.Contains(m.Lines(), "Retiring") {
		t.Fatalf("output:\n%s", m.Lines())
	}
}

// After the update, `lem update --rollback` places the old version's own units again and starts its
// terminal server before its engine; without tmux it is refused before anything changes.
func TestTmuxRollbackToAVersionBeforeV3(t *testing.T) {
	setup := func(t *testing.T) *installtest.Machine {
		m := installed(t, "0.1.0")
		tmuxify(t, m, "0.1.0")
		if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		tmuxRetired(t, m)
		m.Sys.Calls = nil
		m.Out.Reset()
		return m
	}
	t.Run("with tmux", func(t *testing.T) {
		m := setup(t)
		if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if m.Sys.Running() != "0.1.0" || link(t, lib(m, "current")) != "0.1.0" {
			t.Fatalf("running %q", m.Sys.Running())
		}
		if !strings.Contains(m.Read(".config/systemd/user/"+tmuxUnit), `ExecStart="`+m.Tmux+`" -D`) || m.Read(".config/lem/tmux.conf") == "" {
			t.Fatal("lem-tmux.service or tmux.conf was not placed again")
		}
		if e := m.Read(".config/systemd/user/lem-engine.service"); !strings.Contains(e, `Environment="LEM_TMUX_BIN=`+m.Tmux+`"`) {
			t.Fatalf("engine unit:\n%s", e)
		}
		if m.Sys.PID(tmuxUnit) == 0 || !before(m.Sys.Calls, "enable --now "+tmuxUnit, "start lem-engine.service") {
			t.Fatalf("the terminal server was not started before the engine: %v", m.Sys.Calls)
		}
		r := record(t, m)
		if !r.has(filepath.Join(m.L.UnitDir(), tmuxUnit)) || !r.has(filepath.Join(m.L.ConfDir(), "tmux.conf")) {
			t.Fatal("not recorded")
		}
	})
	t.Run("without tmux", func(t *testing.T) {
		m := setup(t)
		in := m.Installer()
		in.Env = maps.Clone(in.Env)
		in.Env["PATH"] = "/nonexistent"
		pid := m.Sys.PID("lem-engine.service")
		snap := m.Snapshot()
		err := in.Update(ctx, install.UpdateOptions{Rollback: true})
		if !errors.Is(err, install.ErrTmux) || !strings.Contains(err.Error(), "0.1.0 keeps Lem's terminals in tmux") {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if !maps.Equal(snap, m.Snapshot()) || m.Sys.PID("lem-engine.service") != pid || m.Sys.Contains("stop") || m.Sys.Running() != "0.2.0" {
			t.Fatalf("the refusal changed something: %v", m.Sys.Calls)
		}
	})
}

// The rollback a failed update makes would need tmux: without it the update does not start.
func TestTmuxUpdateFromAVersionBeforeV3NeedsTmux(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxify(t, m, "0.1.0")
	in := m.Installer()
	in.Env = maps.Clone(in.Env)
	in.Env["PATH"] = "/nonexistent"
	pid := m.Sys.PID("lem-engine.service")
	snap := m.Snapshot()
	if err := in.Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrTmux) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !maps.Equal(snap, m.Snapshot()) || m.Sys.PID("lem-engine.service") != pid || m.Sys.Running() != "0.1.0" {
		t.Fatalf("the refusal changed something: %v", m.Sys.Calls)
	}
}

// Run from a shell of the old server, stopping it would end the run: it is left, and said so. A later
// run of the same version from outside retires it.
func TestTmuxNotRetiredFromInsideIt(t *testing.T) {
	for name, run := range map[string]func(m *installtest.Machine) error{
		"lem update": func(m *installtest.Machine) error {
			return m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))})
		},
		"lem install": func(m *installtest.Machine) error {
			return m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0"))})
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			tmuxify(t, m, "0.1.0")
			pid := m.Sys.PID(tmuxUnit)
			m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/" + tmuxUnit + "\n"
			if err := run(m); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			if m.Sys.Running() != "0.2.0" || m.Sys.Contains("disable --now "+tmuxUnit) || m.Sys.PID(tmuxUnit) != pid ||
				m.Read(".config/systemd/user/"+tmuxUnit) == "" {
				t.Fatalf("running %q, calls %v", m.Sys.Running(), m.Sys.Calls)
			}
			if !strings.Contains(m.Lines(), "runs in a terminal of the old terminal server") {
				t.Fatalf("output:\n%s", m.Lines())
			}
			m.Host.Cgroup = "0::/user.slice/user-1000.slice/session-2.scope\n"
			m.Sys.Calls = nil
			m.Out.Reset()
			if err := run(m); err != nil {
				t.Fatalf("again from outside: %v\n%s", err, m.Lines())
			}
			tmuxRetired(t, m)
			if !strings.Contains(m.Lines(), "checking that version 0.2.0 is healthy") {
				t.Fatalf("retired without a health check:\n%s", m.Lines())
			}
		})
	}
}

// An unhealthy engine of the same version keeps the old server: it is retired only after a health check.
func TestTmuxNotRetiredByAnUnhealthySameVersion(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxify(t, m, "0.1.0")
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/" + tmuxUnit + "\n"
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/session-2.scope\n"
	m.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{CrashLoop: true} })
	if err := m.Sys.Restart(ctx, "lem-engine.service"); err != nil {
		t.Fatal(err)
	}
	m.Sys.Calls = nil
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Sys.Contains("disable --now "+tmuxUnit) || m.Read(".config/systemd/user/"+tmuxUnit) == "" || !strings.Contains(m.Lines(), "was left running: version 0.2.0 is not healthy") {
		t.Fatalf("calls %v\n%s", m.Sys.Calls, m.Lines())
	}
}

func TestUninstallRemovesALeftoverTmuxUnit(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxify(t, m, "0.1.0")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !m.Sys.Contains("disable --now " + tmuxUnit) {
		t.Fatalf("calls %v", m.Sys.Calls)
	}
	for _, p := range []string{".config/systemd/user/" + tmuxUnit, ".config/lem/tmux.conf", ".config/lem", ".local/lib/lem"} {
		if _, err := os.Lstat(filepath.Join(m.Home, p)); err == nil {
			t.Errorf("%s left", p)
		}
	}
	if !strings.Contains(m.Lines(), "It also stops "+tmuxUnit) {
		t.Fatalf("warning:\n%s", m.Lines())
	}

	// Without one, nothing of tmux is touched or named.
	m = installed(t, "0.1.0")
	m.Out.Reset()
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if m.Sys.Contains("disable --now "+tmuxUnit) || strings.Contains(m.Lines(), "lem-tmux") {
		t.Fatalf("calls %v\n%s", m.Sys.Calls, m.Lines())
	}
}

// macOS: the plist booted out and removed, and what the old server left in run/: its socket and the
// copy FIFOs an engine on it made.
func TestMacTmuxRetiredOnceTheNewEngineIsHealthy(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxify(t, m, "0.2.0")
	sock := filepath.Join(m.L.Lib(), "run", "tmux.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	copyDir := filepath.Join(m.L.Lib(), "run", "copy")
	if err := os.Mkdir(copyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(copyDir, "0123456789abcdef"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Sys.Running() != "0.3.0" {
		t.Fatalf("running %q", m.Sys.Running())
	}
	tmuxRetired(t, m)
	noticeFirst(t, m)
	for _, p := range []string{sock, copyDir} {
		if _, err := os.Lstat(p); err == nil {
			t.Errorf("%s is left", p)
		}
	}
	if strings.Contains(m.Read("Library/LaunchAgents/"+enginePlist), "TMUX") {
		t.Fatal("the new engine plist names tmux")
	}
}

func TestMacTmuxRollbackToAVersionBeforeV3(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxify(t, m, "0.2.0")
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	tmuxRetired(t, m)
	m.Sys.Calls = nil
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	sock := filepath.Join(m.L.Lib(), "run", "tmux.sock")
	if tm := m.Read("Library/LaunchAgents/" + tmuxPlist); !strings.Contains(tm, "<string>"+m.Tmux+"</string>") || !strings.Contains(tm, "<string>"+sock+"</string>") {
		t.Fatalf("gg.lem.tmux.plist:\n%s", tm)
	}
	if e := m.Read("Library/LaunchAgents/" + enginePlist); !strings.Contains(e, "<key>LEM_TMUX_SOCK</key><string>"+sock+"</string>") || plistProgram(t, m) != lib(m, "0.2.0/lem") {
		t.Fatalf("engine plist:\n%s", e)
	}
	if m.Sys.Running() != "0.2.0" || m.Sys.PID(tmuxPlist) == 0 || !before(m.Sys.Calls, "enable --now "+tmuxPlist, "start "+enginePlist) {
		t.Fatalf("running %q, calls %v", m.Sys.Running(), m.Sys.Calls)
	}
}

// TMUX naming the old server's socket is a shell of it.
func TestMacTmuxNotRetiredFromInsideIt(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxify(t, m, "0.2.0")
	in.Env["TMUX"] = filepath.Join(m.L.Lib(), "run", "tmux.sock") + ",4242,0"
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Sys.Contains("disable --now "+tmuxPlist) || m.Read("Library/LaunchAgents/"+tmuxPlist) == "" ||
		!strings.Contains(m.Lines(), "runs in a terminal of the old terminal server") {
		t.Fatalf("calls %v\n%s", m.Sys.Calls, m.Lines())
	}
	delete(in.Env, "TMUX")
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	tmuxRetired(t, m)
}

// An update between two versions that both keep their terminals in tmux (v0.1.10 to v0.1.11, made by
// the old binary) cut short after the switch is finished by this installer's next run. That version
// needs its terminal server, so finishing it retires nothing, though the run's own update is refused.
func TestTmuxKeptForAResumedUpdateToAVersionBeforeV3(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	tmuxify(t, m, "0.1.0")
	tmuxify(t, m, "0.2.0")
	var r map[string]any
	b, err := os.ReadFile(lib(m, "install.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	r["pending"] = map[string]any{"op": "update", "from": "0.1.0", "to": "0.2.0", "step": "switched", "old_connected": false}
	b, _ = json.MarshalIndent(r, "", "  ")
	if err := os.WriteFile(lib(m, "install.json"), append(b, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	pid := m.Sys.PID(tmuxUnit)
	err = m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.1.5"))})
	if !errors.Is(err, install.ErrDowngrade) {
		t.Fatalf("the run's own update: %v\n%s", err, m.Lines())
	}
	out := m.Lines()
	if i, j := strings.Index(out, "is the terminal server (tmux)"), strings.Index(out, "finishing it first"); i < 0 || j < 0 || i > j {
		t.Fatalf("the notice is not said before the interrupted update is finished (%d, %d):\n%s", i, j, out)
	}
	if r := record(t, m); r.Pending != nil || link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" {
		t.Fatalf("the interrupted update was not finished: running %q\n%s", m.Sys.Running(), out)
	}
	if m.Sys.Contains("disable --now "+tmuxUnit) || m.Sys.PID(tmuxUnit) != pid || strings.Contains(out, "Retiring") {
		t.Fatalf("the terminal server of a version that needs it was retired: %v\n%s", m.Sys.Calls, out)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), tmuxUnit)); err != nil {
		t.Fatalf("its unit file: %v", err)
	}
}

// A unit file the person changed is theirs: it is said once a run that Lem leaves it, never that it
// is retired, and no later run claims to retire it either.
func TestTmuxChangedUnitIsLeft(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxify(t, m, "0.1.0")
	p := filepath.Join(m.L.UnitDir(), tmuxUnit)
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("# changed by the person\n"); err != nil {
		t.Fatal(err)
	}
	f.Close()
	pid := m.Sys.PID(tmuxUnit)
	for _, v := range []string{"0.2.0", "0.2.0"} {
		m.Out.Reset()
		if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec(v))}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		out := m.Lines()
		if strings.Count(out, "changed since lem install wrote it, so it is left as it is") != 1 || strings.Contains(out, "Retiring") ||
			strings.Contains(out, "Once the new engine is healthy it is stopped") {
			t.Fatalf("output:\n%s", out)
		}
	}
	if m.Sys.Contains("disable --now "+tmuxUnit) || m.Sys.PID(tmuxUnit) != pid || !strings.Contains(m.Read(".config/systemd/user/"+tmuxUnit), "# changed by the person") {
		t.Fatalf("a changed unit was retired: %v", m.Sys.Calls)
	}
}
