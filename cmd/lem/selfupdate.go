// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/selfupdate"
)

// The release this binary is, X.Y.Z[-rc.N], as its signed manifest names it, or "" when it has
// none (a development build). The engine's update rule compares against this and nothing else.
func runningVersion() string {
	return strings.TrimPrefix(releaseVersion(), "v")
}

// Runs the service manager's commands for an update's start; nil runs them for real. A test
// binary never does.
var updateRun func(ctx context.Context, argv []string) ([]byte, int, error)

// The installer the update runs is this binary's own: it holds the key set this machine pinned.
func newUpdateStarter() func(ctx context.Context, version string) error {
	self, err := executable()
	if err != nil {
		self = ""
	}
	env := map[string]string{}
	for _, k := range selfupdate.EnvKeys {
		if v, ok := os.LookupEnv(k); ok {
			env[k] = v
		}
	}
	run := updateRun
	if run == nil && testing.Testing() {
		run = func(context.Context, []string) ([]byte, int, error) { return nil, -1, errTestBinary }
	}
	s := &selfupdate.Starter{Self: self, Env: env, Dir: layoutFrom(environment()).StateDir(), Run: run}
	return s.Start
}
