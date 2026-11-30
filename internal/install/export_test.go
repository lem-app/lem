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

import "context"

// SetHook sets the step hook: called after each named step, an error
// stops the run there as a crash would (I-02).
func SetHook(in *Installer, f func(step string) error) { in.hook = f }

// Render exposes the unit renderer.
func Render(name string, tmpl []byte, lemBin, tmuxBin string) ([]byte, error) {
	return render(name, tmpl, renderValues{LemBin: lemBin, TmuxBin: tmuxBin})
}

// Fetch exposes lem update's download step (fetch.go), which every darwin
// command reaching it refuses before it in phase 1.
func Fetch(ctx context.Context, in *Installer, version string) (string, func(), error) {
	return in.fetch(ctx, version, false)
}
