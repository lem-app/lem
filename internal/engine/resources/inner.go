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
// its pane in focus is. What it says is only the folder a relative path the owner opened is
// tried in, and the one a file they drop is offered: the file is opened, or made, by the rules any is.

// innerFolder is the folder of the pane in focus of the program in front, process front, and
// whether that program is one that says so. home is the user's.
var innerFolder = func(ctx context.Context, front int, home string) (string, bool) {
	return herdr.Folder(ctx, front, home)
}

// agentsFolder is the folder an agent's process works in; a test plants another.
var agentsFolder = folderOfProcess

// shownFolder is the folder of the pane the person sees where process front has panes and says, else
// folder, the terminal's own.
func shownFolder(ctx context.Context, folder, home string, front int) string {
	if front != 0 {
		if inner, ok := innerFolder(ctx, front, home); ok && typeable(inner) {
			return inner
		}
	}
	return folder
}
