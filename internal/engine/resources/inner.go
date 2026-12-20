// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"

	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
)

// A program in front of a terminal may hold terminals of its own, as a terminal multiplexer
// does. Its process works in one folder while the person sees a pane that works in another, so a
// relative path printed in that pane is relative to the pane's. Such a program is asked where
// its pane in focus is. What it says is only a folder a relative path the owner opened is tried
// in: the file found there is opened by the rules any path is.

// innerFolder is the folder of the pane in focus of the program in front, process front, and
// whether that program is one that says so. home is the user's.
var innerFolder = func(ctx context.Context, front int, home string) (string, bool) {
	return herdr.Folder(ctx, front, home)
}
