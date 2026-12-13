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

// Command lem-e2e-userd stands in for `systemd --user` in the end-to-end
// harness (tests only; e2e/README.md, "Machines"). Containers have no user
// manager, so this runs one of the engine's two units the way systemd
// would, from the very templates the installer places
// (internal/engine/resources/internal/tmux/units, resources.Units):
//
//	lem-e2e-userd lem-tmux.service    the tmux server (one container)
//	lem-e2e-userd lem-engine.service   the engine (a sibling container)
//
// For each it reads [Service]: ExecStart, with @TMUX_BIN@ and @LEM_BIN@
// replaced as the installer does and %t (XDG_RUNTIME_DIR) and %E
// (XDG_CONFIG_HOME) expanded as systemd does; RuntimeDirectory (created
// 0700); Restart=on-failure with RestartSec and RestartPreventExitStatus.
// For lem-tmux.service it also places tmux.conf at %E/lem/tmux.conf, and
// binds %t/systemd/private, the socket by which the tmux provider tells
// that a user manager runs (tmux.SystemdUserRunning). The two containers
// share %t (a volume) and their network and PID namespaces, as two units
// of one user session do, so restarting the engine's container leaves the
// shells running, which is what "restart the engine and reattach" needs.
package main

import (
	"bufio"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources"
)

type unit struct {
	execStart   []string
	runtimeDir  string
	restart     string
	restartSec  time.Duration
	preventExit map[int]bool
}

func main() {
	log.SetPrefix("userd: ")
	log.SetFlags(log.LstdFlags)
	if len(os.Args) != 2 {
		log.Fatal("usage: lem-e2e-userd lem-tmux.service|lem-engine.service")
	}
	name := os.Args[1]
	rt, cfg := os.Getenv("XDG_RUNTIME_DIR"), os.Getenv("XDG_CONFIG_HOME")
	if rt == "" || cfg == "" {
		log.Fatal("XDG_RUNTIME_DIR and XDG_CONFIG_HOME are required")
	}
	u, err := load(name, rt, cfg)
	if err != nil {
		log.Fatal(err)
	}
	if u.runtimeDir != "" {
		if err := os.MkdirAll(filepath.Join(rt, u.runtimeDir), 0o700); err != nil {
			log.Fatal(err)
		}
	}
	if name == "lem-tmux.service" {
		if err := userManager(rt); err != nil {
			log.Fatal(err)
		}
		conf, err := resources.Units.ReadFile("units/tmux.conf")
		if err != nil {
			log.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(cfg, "lem"), 0o700); err != nil {
			log.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(cfg, "lem", "tmux.conf"), conf, 0o600); err != nil {
			log.Fatal(err)
		}
	}
	run(name, u)
}

// load reads the unit's [Service] section.
func load(name, rt, cfg string) (*unit, error) {
	b, err := resources.Units.ReadFile("units/" + name)
	if err != nil {
		return nil, err
	}
	repl := strings.NewReplacer("@TMUX_BIN@", bin("TMUX_BIN", "tmux"), "@LEM_BIN@", bin("LEM_BIN", "lem"),
		"%t", rt, "%E", cfg)
	u := &unit{restartSec: 100 * time.Millisecond, preventExit: map[int]bool{}}
	section := ""
	sc := bufio.NewScanner(strings.NewReader(string(b)))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		switch {
		case line == "" || strings.HasPrefix(line, "#"):
			continue
		case strings.HasPrefix(line, "["):
			section = line
			continue
		}
		if section != "[Service]" {
			continue
		}
		k, v, _ := strings.Cut(line, "=")
		switch k {
		case "ExecStart":
			u.execStart = strings.Fields(repl.Replace(v))
		case "RuntimeDirectory":
			u.runtimeDir = v
		case "Restart":
			u.restart = v
		case "RestartSec":
			n, err := strconv.Atoi(v)
			if err != nil {
				return nil, fmt.Errorf("%s: RestartSec=%s", name, v)
			}
			u.restartSec = time.Duration(n) * time.Second
		case "RestartPreventExitStatus":
			for _, f := range strings.Fields(v) {
				n, err := strconv.Atoi(f)
				if err != nil {
					return nil, fmt.Errorf("%s: RestartPreventExitStatus=%s", name, v)
				}
				u.preventExit[n] = true
			}
		}
	}
	if len(u.execStart) == 0 {
		return nil, fmt.Errorf("%s: no ExecStart", name)
	}
	return u, nil
}

func bin(env, def string) string {
	if v := os.Getenv(env); v != "" {
		return v
	}
	p, err := exec.LookPath(def)
	if err != nil {
		return def
	}
	return p
}

// userManager binds %t/systemd/private and accepts nothing on it: only its
// existence as a socket is consulted.
func userManager(rt string) error {
	dir := filepath.Join(rt, "systemd")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "private")
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	return nil
}

// run keeps the unit's process up as Restart=on-failure does, and passes
// SIGTERM and SIGINT on, as systemd's stop does.
func run(name string, u *unit) {
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT)
	for {
		log.Printf("%s: starting %s", name, strings.Join(u.execStart, " "))
		cmd := exec.Command(u.execStart[0], u.execStart[1:]...)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, os.Stdout, os.Stderr
		if err := cmd.Start(); err != nil {
			log.Fatalf("%s: %v", name, err)
		}
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		var err error
		select {
		case s := <-sigs:
			_ = cmd.Process.Signal(s)
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				_ = cmd.Process.Kill()
				<-done
			}
			log.Printf("%s: stopped", name)
			os.Exit(0)
		case err = <-done:
		}
		code := cmd.ProcessState.ExitCode()
		log.Printf("%s: exited: %v (status %d)", name, err, code)
		if code == 0 || u.restart != "on-failure" || u.preventExit[code] {
			log.Printf("%s: not restarting", name)
			select {} // like an inactive unit: the container stays up
		}
		time.Sleep(u.restartSec)
	}
}
