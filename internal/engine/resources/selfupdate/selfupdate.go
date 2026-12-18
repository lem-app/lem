// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package selfupdate is the engine's side of machine.update: the owner asked, through the
// control plane, for this machine to update Lem Engine to a named release. The engine decides
// whether to, and the installer (lem update) does the rest with every check it makes by hand:
// a manifest signed with the key this machine pinned, naming the version asked for, no
// downgrade and no persisted-format change without a person at a terminal.
//
// The control plane is trusted with the owner's authority (SECURITY.md), so it could already
// run anything in a terminal. What this keeps true even so is that this path installs nothing
// but a genuine signed release newer than the one running.
package selfupdate

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/release"
)

// Messages go to the owner's dashboard as they are.
var (
	errDev = resource.Errorf(resource.ErrUnsupported,
		"This engine is a development build, which updates only by hand.", "")
	errRunning = resource.Errorf(resource.ErrBusy, "An update is already running on this machine.", "")
)

// Check is the engine's own rule for an update it was asked for, whatever asked: want must be
// newer than running, and a release candidate only over a candidate of the same version, so a
// machine on a stable release never moves to a pre-release this way. already reports that
// running is want, which is not a refusal: a resend of a request that succeeded meets the
// engine it started.
func Check(running, want string) (already bool, err error) {
	w, err := release.ParseVersion(want)
	if err != nil {
		return false, resource.Errorf(resource.ErrInvalidArgument, "That is not a release version.", err.Error())
	}
	r, err := release.ParseVersion(strings.TrimPrefix(running, "v"))
	if err != nil {
		return false, errDev
	}
	switch c := w.Compare(r); {
	case c == 0:
		return true, nil
	case c < 0:
		return false, resource.Errorf(resource.ErrInvalidArgument,
			fmt.Sprintf("Lem Engine %s is older than the %s this machine runs; it is not installed.", w, r), "")
	}
	if w.RC != 0 && (r.RC == 0 || r.Major != w.Major || r.Minor != w.Minor || r.Patch != w.Patch) {
		return false, resource.Errorf(resource.ErrInvalidArgument,
			fmt.Sprintf("%s is a release candidate; this machine takes one only by hand.", w), "")
	}
	return false, nil
}

// Starter starts `Self update --version vX` as a service of its own under the user's service
// manager. A child of the engine would be in the engine's control group (or process group),
// and the update restarts the engine: it would end itself halfway.
type Starter struct {
	Self string
	// Variables the installer reads its layout from, passed as the engine has them: the user
	// manager's own environment need not hold them.
	Env map[string]string
	// macOS: the job's description and its output go here.
	Dir string
	// Runs a command of the service manager; nil runs it for real.
	Run func(ctx context.Context, argv []string) (out []byte, code int, err error)
}

// The service's name, which journalctl --user -u and launchctl print take.
const (
	SystemdUnit  = "lem-update"
	LaunchdLabel = "gg.lem.update"
)

// The variables the update gets from the engine.
var EnvKeys = []string{"XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"}

func (s *Starter) command(version string) []string {
	return []string{s.Self, "update", "--version", "v" + version}
}

func (s *Starter) run(ctx context.Context, argv ...string) ([]byte, int, error) {
	if s.Run != nil {
		return s.Run(ctx, argv)
	}
	out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return out, ee.ExitCode(), nil
	}
	if err != nil {
		return out, -1, err
	}
	return out, 0, nil
}

// Start returns once the service manager has the update; the update itself ends with the
// engine restarted on the new version, or rolled back to this one.
func (s *Starter) Start(ctx context.Context, version string) error {
	if _, err := release.ParseVersion(version); err != nil {
		return resource.Errorf(resource.ErrInvalidArgument, "That is not a release version.", err.Error())
	}
	if !filepath.IsAbs(s.Self) {
		return resource.Errorf(resource.ErrUnavailable, "This engine cannot find its own program to update.", s.Self)
	}
	// systemd rewrites "$NAME" and "%x" in a command and its settings: a path holding one
	// could name another file than the one checked.
	for _, a := range append(s.command(version), envValues(s.Env)...) {
		if strings.ContainsAny(a, "$%") {
			return resource.Errorf(resource.ErrUnavailable, "This engine cannot start an update from where it is installed.",
				fmt.Sprintf("%q holds a $ or a %%", a))
		}
	}
	return s.start(ctx, version)
}

func envValues(env map[string]string) []string {
	var out []string
	for _, k := range EnvKeys {
		if v, ok := env[k]; ok {
			out = append(out, v)
		}
	}
	return out
}

func failed(what string, out []byte, code int) error {
	return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.",
		fmt.Sprintf("%s: exit %d: %s", what, code, bytes.TrimSpace(out)))
}
