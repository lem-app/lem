// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import "context"

// SetHook sets the step hook: called after each named step, an error
// stops the run there as a crash would.
func SetHook(in *Installer, f func(step string) error) { in.hook = f }

// Render exposes the unit renderer.
func Render(name string, tmpl []byte, lemBin, tmuxBin string) ([]byte, error) {
	return render(name, tmpl, renderValues{LemBin: lemBin, TmuxBin: tmuxBin})
}

// Fetch exposes lem update's download step (fetch.go).
func Fetch(ctx context.Context, in *Installer, version string) (string, func(), error) {
	return in.fetch(ctx, version, false)
}
