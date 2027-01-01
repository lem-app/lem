// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"fmt"
	"path/filepath"
	"strings"
)

// Nothing in this package reads the environment or resolves HOME itself.
type Layout struct {
	Home       string
	ConfigHome string
	StateHome  string
	DataHome   string
	CacheHome  string
	RuntimeDir string

	// Anything but "darwin", "" included, is Linux under systemd --user.
	OS string
}

func (l Layout) darwin() bool { return l.OS == "darwin" }

func (l Layout) goos() string {
	if l.darwin() {
		return "darwin"
	}
	return "linux"
}

func LayoutFrom(env map[string]string) Layout {
	home := env["HOME"]
	xdg := func(name, def string) string {
		if v := env[name]; v != "" && filepath.IsAbs(v) {
			return filepath.Clean(v)
		}
		return filepath.Join(home, def)
	}
	l := Layout{
		Home:       filepath.Clean(home),
		ConfigHome: xdg("XDG_CONFIG_HOME", ".config"),
		StateHome:  xdg("XDG_STATE_HOME", ".local/state"),
		DataHome:   xdg("XDG_DATA_HOME", ".local/share"),
		CacheHome:  xdg("XDG_CACHE_HOME", ".cache"),
	}
	if v := env["XDG_RUNTIME_DIR"]; v != "" && filepath.IsAbs(v) {
		l.RuntimeDir = filepath.Clean(v)
	}
	return l
}

// The uninstaller computes its delete set from these, never from install.json alone.
const (
	unitEngine   = "lem-engine.service"
	caFile       = "ca.pem"
	recordName   = "install.json"
	lockName     = ".lock"
	currentLink  = "current"
	previousLink = "previous"
	stagingMark  = ".lem-staging"

	// Frozen at the first darwin release, like the systemd unit names.
	plistEngine = EngineLabel + ".plist"
	runDir      = "run"
	engineLog   = "engine.log"
	// sun_path is 104 bytes on macOS; the holder binds its own socket, and needs only the NUL.
	maxHolderSockPath = 103

	// The terminal holder is in no release's unit files: the engine starts it, as a transient
	// unit or a job described in the holder's own directory. The names are the engine's
	// (ptyholder), which cmd/lem's tests hold these to.
	unitHolder       = "lem-pty-holder.service"
	plistHolder      = "gg.lem.holder.plist"
	holderRuntimeDir = "lem-holder"
	holderRunDir     = "holder"
	holderSock       = "holder.sock"
	holderLock       = "holder.lock"
	holderLog        = "holder.log"

	// The engine unit's RuntimeDirectory.
	engineRuntimeDir = "lem"
	agentSock        = "agent.sock"
	openSock         = "open.sock"
	connectSock      = "connect.sock"
	servicesDir      = "services"
)

func (l Layout) holderUnit() string {
	if l.darwin() {
		return plistHolder
	}
	return unitHolder
}

// "" when this user has no runtime directory: no holder can run then.
func (l Layout) HolderDir() string {
	if l.darwin() {
		return filepath.Join(l.RunDir(), holderRunDir)
	}
	if l.RuntimeDir == "" {
		return ""
	}
	return filepath.Join(l.RuntimeDir, holderRuntimeDir)
}

func (l Layout) HolderSock() string {
	if d := l.HolderDir(); d != "" {
		return filepath.Join(d, holderSock)
	}
	return ""
}

// AgentSock is where the engine takes the links of coding agents' helpers, in the engine's own
// runtime directory; "" when this user has none.
func (l Layout) AgentSock() string { return l.engineSock(agentSock) }

// OpenSock is where the engine takes what programs want opened, beside AgentSock.
func (l Layout) OpenSock() string { return l.engineSock(openSock) }

// ConnectSock is where the engine takes programs that want a service of another machine, beside AgentSock.
func (l Layout) ConnectSock() string { return l.engineSock(connectSock) }

// ServicesDir is where the engine has a socket for each service of another machine, beside ConnectSock.
func (l Layout) ServicesDir() string { return l.engineSock(servicesDir) }

func (l Layout) engineSock(name string) string {
	if l.darwin() {
		return filepath.Join(l.RunDir(), name)
	}
	if l.RuntimeDir == "" {
		return ""
	}
	return filepath.Join(l.RuntimeDir, engineRuntimeDir, name)
}

// Beside the engine's log, and like it never removed by the installer.
func (l Layout) HolderLog() string { return filepath.Join(l.StateDir(), holderLog) }

// What a user types to end the holder, and with it every terminal it holds.
func (l Layout) HolderStopCommand() string {
	if l.darwin() {
		return "launchctl bootout gui/$(id -u)/" + strings.TrimSuffix(plistHolder, ".plist")
	}
	return "systemctl --user stop " + unitHolder
}

func (l Layout) engineUnit() string {
	if l.darwin() {
		return plistEngine
	}
	return unitEngine
}

// macOS has no XDG_RUNTIME_DIR, and $TMPDIR is cleaned of unaccessed files.
func (l Layout) RunDir() string { return filepath.Join(l.Lib(), runDir) }

func (l Layout) EngineLog() string { return filepath.Join(l.StateDir(), engineLog) }

func (l Layout) Lib() string { return filepath.Join(l.Home, ".local", "lib", "lem") }

func (l Layout) BinDir() string { return filepath.Join(l.Home, ".local", "bin") }

func (l Layout) UnitDir() string {
	if l.darwin() {
		return filepath.Join(l.Home, "Library", "LaunchAgents")
	}
	return filepath.Join(l.ConfigHome, "systemd", "user")
}

func (l Layout) ConfDir() string { return filepath.Join(l.ConfigHome, "lem") }

// The installer never writes here; only uninstall --purge-state renames it.
func (l Layout) StateDir() string { return filepath.Join(l.StateHome, "lem") }

func (l Layout) CurrentBin() string { return filepath.Join(l.Lib(), currentLink, "lem") }

func (l Layout) check() error {
	if !filepath.IsAbs(l.Home) || l.Home == "/" {
		return refuse(ErrLayout, fmt.Sprintf("HOME is %q", l.Home), "set HOME to your home directory")
	}
	if !isUnder(l.ConfigHome, l.Home) || l.ConfigHome == l.Home {
		return refuse(ErrLayout, fmt.Sprintf("XDG_CONFIG_HOME (%s) is outside HOME (%s); the installer writes only inside HOME", l.ConfigHome, l.Home),
			"unset XDG_CONFIG_HOME or point it inside your home directory, in your shell and in the user manager")
	}
	return nil
}

// The only directories uninstall may remove (when recorded as created and empty).
func (l Layout) createdDirs() []string {
	var out []string
	seen := map[string]bool{}
	add := func(p string) {
		var chain []string
		for q := p; isUnder(q, l.Home) && q != l.Home; q = filepath.Dir(q) {
			chain = append([]string{q}, chain...)
		}
		for _, q := range chain {
			if !seen[q] {
				seen[q] = true
				out = append(out, q)
			}
		}
	}
	add(l.Lib())
	add(l.BinDir())
	add(l.UnitDir())
	add(l.ConfDir())
	if l.darwin() {
		add(l.RunDir())
	}
	return out
}
