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

//go:build darwin

package main

import (
	"context"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

// startEngineLog is lem engine run's first act on darwin. The gg.lem.engine
// plist sets LEM_LOG_FILE (~/.local/state/lem/engine.log) and no
// StandardOutPath or StandardErrorPath, so without this file the engine's
// output would go to /dev/null. Unset, nothing changes. A file that cannot
// be opened is reported on stderr and the engine runs on: a missing log is
// not a reason to stop serving. The returned func stops the hourly check.
func startEngineLog(stderr io.Writer) (stop func()) {
	path := os.Getenv("LEM_LOG_FILE")
	if path == "" {
		return func() {}
	}
	l, err := newEngineLog(path, redirectStdio)
	if err == nil {
		err = l.check(true)
	}
	if err != nil {
		sayTo(stderr, "lem: LEM_LOG_FILE: %v\n", err)
		return func() {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	go l.run(ctx, engineLogEvery, func(err error) { sayTo(stderr, "lem: log file: %v\n", err) })
	return cancel
}

// redirectStdio makes f the process's stdout and stderr.
func redirectStdio(f *os.File) error {
	for _, fd := range []int{1, 2} {
		if err := unix.Dup2(int(f.Fd()), fd); err != nil {
			return err
		}
	}
	return nil
}
