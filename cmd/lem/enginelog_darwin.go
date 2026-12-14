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

// The plist sets no StandardOutPath, so without this file the output goes to /dev/null.
// A log that cannot be opened is reported and the engine runs on.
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

func redirectStdio(f *os.File) error {
	for _, fd := range []int{1, 2} {
		if err := unix.Dup2(int(f.Fd()), fd); err != nil {
			return err
		}
	}
	return nil
}
