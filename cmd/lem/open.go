// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/opener"
	"github.com/lem-app/lem/internal/install"
)

// What a shell says of a program that is not there. The programs that open a page take it for a
// machine without a browser, and print the address instead.
const exitNoOpener = 127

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
	self, err := executable()
	if err != nil {
		return exitNoOpener
	}
	if real := install.FindXDGOpen(self, filepath.SplitList(environment()["PATH"])); real != "" {
		if err := execve(real, append([]string{install.XDGOpen}, args...), os.Environ()); err != nil {
			return exitNoOpener
		}
	}
	return openPage(args)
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
