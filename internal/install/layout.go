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
	unitTmux     = "lem-tmux.service"
	tmuxConf     = "tmux.conf"
	caFile       = "ca.pem"
	recordName   = "install.json"
	lockName     = ".lock"
	currentLink  = "current"
	previousLink = "previous"
	stagingMark  = ".lem-staging"

	// Frozen at the first darwin release, like the systemd unit names.
	plistEngine = EngineLabel + ".plist"
	plistTmux   = "gg.lem.tmux.plist"
	runDir      = "run"
	tmuxSock    = "tmux.sock"
	// The engine makes it at its start, so it is in no record.
	copyFIFODir = "copy"
	engineLog   = "engine.log"
	// sun_path is 104 bytes on macOS, and tmux needs its terminating NUL.
	maxSockPath = 100
)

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

func (l Layout) templateNames() []string {
	if l.darwin() {
		return darwinTemplateNames
	}
	return templateNames
}

var darwinTemplateNames = []string{plistTmux, plistEngine, tmuxConf}

// macOS has no XDG_RUNTIME_DIR, and $TMPDIR is cleaned of unaccessed files.
func (l Layout) RunDir() string { return filepath.Join(l.Lib(), runDir) }

func (l Layout) TmuxSock() string { return filepath.Join(l.RunDir(), tmuxSock) }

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
