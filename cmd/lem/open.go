// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/opener"
	"github.com/lem-app/lem/internal/install"
)

// What a shell says of a program that is not there. The programs that open a page take it for a
// machine without a browser, and print the address instead.
const exitNoOpener = 127

const browserEnv = "BROWSER"

// In the environment of what standInXDGOpen gave way to. Lem in there under the same name, of
// another version perhaps, gives way to nothing: the two would for ever, each to the other.
const gaveWayEnv = "LEM_XDG_OPEN_GAVE_WAY"

var execve = syscall.Exec

// runAs is lem under another of its names; false for its own. A link made by install.PlaceOpener.
func runAs(name string, args []string) (code int, ok bool) {
	switch filepath.Base(name) {
	case install.OpenerName:
		return openPage(args), true
	case install.XDGOpen:
		return standInXDGOpen(args), true
	}
	return 0, false
}

// openPage says nothing whatever comes of it: the program that ran it knows what to say.
func openPage(args []string) int {
	sock := layoutFrom(environment()).OpenSock()
	if len(args) != 1 || sock == "" || !opener.Ask(context.Background(), sock, args[0]) {
		return exitNoOpener
	}
	return 0
}

// standInXDGOpen gives way to an xdg-open of the machine's own, which may have come since.
func standInXDGOpen(args []string) int {
	if _, did := os.LookupEnv(gaveWayEnv); did {
		return openPage(args)
	}
	self, err := executable()
	if err != nil {
		return exitNoOpener
	}
	if real := install.FindXDGOpen(self, filepath.SplitList(environment()["PATH"])); real != "" {
		if err := execve(real, append([]string{install.XDGOpen}, args...), append(os.Environ(), gaveWayEnv+"=1")); err != nil {
			return exitNoOpener
		}
	}
	return openPage(args)
}

// giveShellsABrowser has the programs in this holder's terminals open pages by Lem's opener, for
// those that ask BROWSER first or have no xdg-open to run. What the user set stands, if to
// nothing. Programs split BROWSER at colons, and some at spaces.
func giveShellsABrowser() {
	path := layoutFrom(environment()).Opener()
	if _, set := os.LookupEnv(browserEnv); set || !filepath.IsAbs(path) || strings.ContainsAny(path, ": \t\n") {
		return
	}
	if _, err := os.Stat(path); err == nil {
		_ = os.Setenv(browserEnv, path)
	}
}

func placeOpener(logger *log.Logger) {
	self, err := executable()
	if err == nil {
		env := environment()
		err = install.PlaceOpener(layoutFrom(env), self, env["PATH"])
	}
	if err != nil {
		say(logger, "open: a program's wish to open a page may not reach your browser: %v", err)
	}
}
