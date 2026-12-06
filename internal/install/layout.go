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
	"fmt"
	"path/filepath"
)

// Layout is where everything goes (ADR-0005 §6.5). It is computed by
// LayoutFrom from environment values main passes in; nothing in this
// package reads the environment or resolves HOME itself (§6.1, §11.1), so
// a test's layout is a temporary directory and nothing else.
type Layout struct {
	Home       string // $HOME
	ConfigHome string // effective $XDG_CONFIG_HOME
	StateHome  string // effective $XDG_STATE_HOME
	DataHome   string // effective $XDG_DATA_HOME
	CacheHome  string // effective $XDG_CACHE_HOME
	RuntimeDir string // $XDG_RUNTIME_DIR, "" if unset

	// OS is runtime.GOOS, set by main: "darwin" is macOS under launchd
	// (ADR-0008 §6.4); anything else, "" included, is Linux under
	// systemd --user, exactly as before.
	OS string
}

// darwin reports a macOS layout (ADR-0008).
func (l Layout) darwin() bool { return l.OS == "darwin" }

// goos is the release platform of this layout.
func (l Layout) goos() string {
	if l.darwin() {
		return "darwin"
	}
	return "linux"
}

// LayoutFrom computes the layout from environment values (HOME and the
// XDG_* variables), with the XDG rules: an unset or relative value means
// the default under HOME. It is used for the shell's environment and for
// the user manager's alike, so the two can be compared (§6.3).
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

// Fixed names (§6.5). They are the code's, and the uninstaller computes
// its delete set from them, never from install.json alone.
const (
	unitEngine   = "lem-engine.service"
	unitTmux     = "lem-tmux.service"
	tmuxConf     = "tmux.conf"
	caFile       = "ca.pem"
	recordName   = "install.json"
	lockName     = ".lock"
	currentLink  = "current"
	previousLink = "previous"
	stagingMark  = ".lem-staging"

	// macOS (ADR-0008 §6.2, §6.4): the two LaunchAgents' files (their
	// labels are the names without .plist), the tmux socket's directory
	// inside the library, and the socket. Frozen at the first darwin
	// release, like the systemd unit names.
	plistEngine = EngineLabel + ".plist"
	plistTmux   = "gg.lem.tmux.plist"
	runDir      = "run"
	tmuxSock    = "tmux.sock"
	// copyFIFODir is the engine's directory for its program-copy FIFOs,
	// run/copy (tmux.DefaultCopyDir on darwin): the engine makes it at
	// its start, so it is in no record.
	copyFIFODir = "copy"
	engineLog   = "engine.log"
	// maxSockPath bounds the socket's path: sun_path is 104 bytes on
	// macOS, and tmux needs its terminating NUL (ADR-0008 §6.4).
	maxSockPath = 100
)

// engineUnit and tmuxUnit are the supervisor's file names for the two jobs.
func (l Layout) engineUnit() string {
	if l.darwin() {
		return plistEngine
	}
	return unitEngine
}

func (l Layout) tmuxUnit() string {
	if l.darwin() {
		return plistTmux
	}
	return unitTmux
}

// templateNames are the three files a release's units/ holds for this
// platform, in the order they are placed.
func (l Layout) templateNames() []string {
	if l.darwin() {
		return darwinTemplateNames
	}
	return templateNames
}

var darwinTemplateNames = []string{plistTmux, plistEngine, tmuxConf}

// RunDir is ~/.local/lib/lem/run (0700), the tmux socket's directory on
// macOS, created and recorded by the installer: macOS has no
// XDG_RUNTIME_DIR, and $TMPDIR is cleaned of unaccessed files.
func (l Layout) RunDir() string { return filepath.Join(l.Lib(), runDir) }

// TmuxSock is the tmux socket on macOS, rendered into both plists.
func (l Layout) TmuxSock() string { return filepath.Join(l.RunDir(), tmuxSock) }

// EngineLog is the engine's own log file on macOS (it rotates it itself).
func (l Layout) EngineLog() string { return filepath.Join(l.StateDir(), engineLog) }

// Lib is ~/.local/lib/lem (0700): version directories, current, previous,
// install.json, .lock and .staging-*.
func (l Layout) Lib() string { return filepath.Join(l.Home, ".local", "lib", "lem") }

// BinDir is ~/.local/bin, where the lem symlink goes.
func (l Layout) BinDir() string { return filepath.Join(l.Home, ".local", "bin") }

// UnitDir is $XDG_CONFIG_HOME/systemd/user; on macOS ~/Library/LaunchAgents.
func (l Layout) UnitDir() string {
	if l.darwin() {
		return filepath.Join(l.Home, "Library", "LaunchAgents")
	}
	return filepath.Join(l.ConfigHome, "systemd", "user")
}

// ConfDir is $XDG_CONFIG_HOME/lem (tmux.conf, ca.pem).
func (l Layout) ConfDir() string { return filepath.Join(l.ConfigHome, "lem") }

// StateDir is $XDG_STATE_HOME/lem, the engine's. The installer reads it
// (status.json, schemas, cp_origin) and never writes there; only
// uninstall --purge-state renames it.
func (l Layout) StateDir() string { return filepath.Join(l.StateHome, "lem") }

// CurrentBin is the path the units run: current/lem.
func (l Layout) CurrentBin() string { return filepath.Join(l.Lib(), currentLink, "lem") }

// check refuses a layout the installer cannot keep inside HOME.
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

// createdDirs are the directories the installer may create, outermost
// first, and so the only ones uninstall may remove (when recorded as
// created and empty).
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
