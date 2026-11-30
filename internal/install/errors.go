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

import "errors"

// Every refusal is a *Refusal wrapping one of these kinds, so callers and
// tests can tell them apart with errors.Is, and its text says what
// happened and what to do.
var (
	ErrRoot              = errors.New("running as root")
	ErrNoUserManager     = errors.New("no systemd user manager")
	ErrTmux              = errors.New("tmux missing or too old")
	ErrEnvironment       = errors.New("the shell and the user manager disagree")
	ErrNetworkHome       = errors.New("home or state directory on a network file system")
	ErrLayout            = errors.New("an unusable directory layout")
	ErrOtherControlPlane = errors.New("enrolled to another control plane")
	ErrLocked            = errors.New("another lem install, update or uninstall is running")
	ErrNewerRecord       = errors.New("install.json was written by a newer lem")
	ErrCorruptRecord     = errors.New("install.json is unreadable")
	ErrNotInstalled      = errors.New("lem is not installed")
	ErrDowngrade         = errors.New("an older release")
	ErrSameVersion       = errors.New("the installed version with different contents")
	ErrFormatChange      = errors.New("the update changes a persisted format")
	ErrNotOurs           = errors.New("a file the installer did not write")
	ErrTemplate          = errors.New("a unit template the installer refuses")
	ErrVerify            = errors.New("systemd refused the rendered units")
	ErrNoRollbackTarget  = errors.New("no version to roll back to")
	ErrRollbackFloor     = errors.New("rollback refused: format change")
	ErrUnhealthy         = errors.New("the new version did not become healthy")
	ErrRollbackFailed    = errors.New("the rollback did not become healthy either")
	ErrRevoked           = errors.New("the owner removed this machine")
	ErrNotConfirmed      = errors.New("not confirmed")
	ErrEnrollPending     = errors.New("enrollment not completed") // installed; one step left (lem install exits 3)
	ErrEnrollFailed      = errors.New("enrollment failed")        // installed; the enrollment failed or was declined
	ErrFetch             = errors.New("a release could not be fetched")
)

// Refusal is an installer error: Kind (one of the Err* above), what
// happened and, when there is one, the command or step that fixes it.
type Refusal struct {
	Kind error
	What string
	Fix  string
}

func (r *Refusal) Error() string {
	if r.Fix == "" {
		return r.What
	}
	return r.What + "\n  " + r.Fix
}

func (r *Refusal) Unwrap() error { return r.Kind }

func refuse(kind error, what, fix string) error {
	return &Refusal{Kind: kind, What: what, Fix: fix}
}
