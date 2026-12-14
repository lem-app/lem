// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
