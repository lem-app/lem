// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Command lem-e2e-userd stands in for `systemd --user` in the end-to-end
// harness, running one engine unit from the installer's own templates. The two
// containers share %t and their network and PID namespaces, so restarting the
// engine's container leaves the shells running.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/screen"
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
	if filepath.Base(os.Args[0]) == "systemd-run" {
		os.Exit(systemdRun(os.Args[1:], os.Stdout))
	}
	if len(os.Args) != 2 {
		log.Fatal("usage: lem-e2e-userd manager|lem-holder|lem-tmux.service|lem-engine.service")
	}
	name := os.Args[1]
	rt, cfg := os.Getenv("XDG_RUNTIME_DIR"), os.Getenv("XDG_CONFIG_HOME")
	if rt == "" || cfg == "" {
		log.Fatal("XDG_RUNTIME_DIR and XDG_CONFIG_HOME are required")
	}
	if name == "manager" {
		// The user manager alone, in the container that owns the machine's namespaces: what
		// the engine has it start outlives the engine's container.
		if err := userManager(rt); err != nil {
			log.Fatal(err)
		}
		if err := manage(rt); err != nil {
			log.Fatal(err)
		}
	}
	if name == "lem-holder" {
		// The terminal holder, in the container that owns the machine's namespaces: the
		// shells outlive the engine's container. No unit file names it; its bounds are the
		// engine's defaults.
		if err := userManager(rt); err != nil {
			log.Fatal(err)
		}
		args := append([]string{bin("LEM_BIN", "lem"), "pty-holder"},
			resources.HolderArgs(screen.Limits{Terminal: 16 << 20, Machine: 512 << 20})...)
		run(name, &unit{execStart: args, restart: "on-failure", restartSec: 100 * time.Millisecond, preventExit: map[int]bool{}})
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

// A transient unit, as systemd-run asks the user manager for one.
type transient struct {
	Unit string
	Argv []string
}

func transientSocket(rt string) string { return filepath.Join(rt, "systemd", "transient") }

// manage starts the transient units it is asked for, each once while it runs, as children of
// its own, and ends them when it is ended. It returns only an error.
func manage(rt string) error {
	path := transientSocket(rt)
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	var mu sync.Mutex
	units := map[string]*exec.Cmd{}
	go func() {
		sigs := make(chan os.Signal, 1)
		signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT)
		<-sigs
		mu.Lock()
		for name, c := range units {
			log.Printf("%s: stopping", name)
			_ = c.Process.Signal(syscall.SIGTERM)
		}
		mu.Unlock()
		for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
			mu.Lock()
			n := len(units)
			mu.Unlock()
			if n == 0 {
				break
			}
		}
		os.Exit(0)
	}()
	start := func(u transient) error {
		mu.Lock()
		defer mu.Unlock()
		if units[u.Unit] != nil {
			return fmt.Errorf("Failed to start transient service unit: Unit %s was already loaded or has a fragment file.", u.Unit)
		}
		if u.Unit == "" || len(u.Argv) == 0 {
			return fmt.Errorf("no unit or no command")
		}
		log.Printf("%s: starting %s", u.Unit, strings.Join(u.Argv, " "))
		c := exec.Command(u.Argv[0], u.Argv[1:]...)
		c.Stdout, c.Stderr = os.Stdout, os.Stderr
		if err := c.Start(); err != nil {
			return err
		}
		units[u.Unit] = c
		go func() {
			err := c.Wait()
			log.Printf("%s: exited: %v", u.Unit, err)
			mu.Lock()
			delete(units, u.Unit)
			mu.Unlock()
		}()
		return nil
	}
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		var u transient
		if err := json.NewDecoder(c).Decode(&u); err == nil {
			if err := start(u); err != nil {
				fmt.Fprint(c, err)
			}
		}
		_ = c.Close()
	}
}

// systemdRun stands in for systemd-run: it has the machine's user manager start the command.
func systemdRun(args []string, out io.Writer) int {
	var u transient
	for i, a := range args {
		if a == "--" {
			u.Argv = args[i+1:]
			break
		}
		if v, ok := strings.CutPrefix(a, "--unit="); ok {
			u.Unit = v
		}
	}
	c, err := net.Dial("unix", transientSocket(os.Getenv("XDG_RUNTIME_DIR")))
	if err != nil {
		fmt.Fprintln(out, err)
		return 1
	}
	defer c.Close()
	if err := json.NewEncoder(c).Encode(u); err != nil {
		fmt.Fprintln(out, err)
		return 1
	}
	if said, err := io.ReadAll(c); err != nil || len(said) > 0 {
		fmt.Fprintf(out, "%s\n", said)
		return 1
	}
	return 0
}
