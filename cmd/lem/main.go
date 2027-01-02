// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"sync"

	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/release"
)

// Set at build time with -ldflags -X. The version is not: a release candidate and the stable
// release promoted from it are the same binary, which reads its version from the signed manifest
// the installer keeps beside it.
var commit = "unknown"

// "" for a binary with no manifest of its own beside it: a development build, or a release binary
// run from anywhere but its version directory.
var releaseVersion = sync.OnceValue(func() string { return release.SelfVersion(commit) })

const usage = `usage:
  lem enroll [--cp https://lem.example]   (a line's token in LEM_TOKEN)
  lem engine run
  lem status
  lem lock status
  lem lock off
  lem install --from DIR [--cp ORIGIN [--ca-file F]] [--enable-linger] [--no-plugin]   (a line's token in LEM_TOKEN)
  lem install --from DIR --no-enroll [--enable-linger] [--no-plugin]
  (without --cp: the hosted service, https://app.lem.gg; a self-hosted control plane needs --cp)
  lem update [--from DIR | --version vX.Y.Z] [--check] [--accept-format-change] | lem update --rollback
  lem uninstall [--yes] [--purge-state] [--disable-linger] [--remove-from-account | --keep-in-account]
  lem plugin | lem plugin add AGENT | lem plugin remove [AGENT] [--yes]   (AGENT: claude-code, opencode)
  lem connect [SERVICE [MACHINE]]   (a service on another of your machines; alone: the services this one has access to)
  lem open ADDRESS   (in a terminal of Lem's: asks you in your browser)
  lem version [--keys | --formats | --protocol]
`

// Run by the engine, never typed: the process that owns the shells' terminals.
const holderCommand = "pty-holder"

// Run by a coding agent's plugin, never typed: its line to the engine.
const agentLinkCommand = "agent-link"

func main() {
	if code, ok := runAs(os.Args[0], os.Args[1:]); ok {
		os.Exit(code)
	}
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return runWith(productionDeps, args, stdin, stdout, stderr)
}

func engineRun(stderr io.Writer) int {
	boundProcs()
	code := runEngine(stderr)
	if code == exitRevoked {
		stopRevokedJob(stderr) // else launchd respawns a revoked engine every 30 s
	}
	return code
}

func runWith(newDeps depsFunc, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case "enroll":
		return runEnroll(args[1:], stdin, stdout, stderr)
	case "engine":
		if len(args) == 2 && args[1] == "run" {
			return engineRun(stderr)
		}
	case holderCommand:
		// Under launchd the holder's output goes nowhere unless it opens a file for it, as the
		// engine does. The variable that names the file is the holder's alone: it is taken
		// out before any shell could inherit it.
		defer startEngineLog(stderr)()
		boundProcs()
		_ = os.Unsetenv(ptyholder.LogFileEnv)
		giveShellsABrowser()
		// The bounds on the screens' memory are the engine's to say, on the command line.
		lim, rest, err := ptyholder.ParseArgs(args[1:])
		if err != nil {
			fmt.Fprintf(stderr, "lem pty-holder: %v\n", err)
			return 2
		}
		newScreen, done := ptyholder.Emulator(lim)
		defer done()
		return ptyholder.Main(rest, stderr, newScreen)
	case agentLinkCommand:
		if sock := layoutFrom(environment()).AgentSock(); len(args) == 1 && sock != "" {
			boundProcs()
			agent.Link{Socket: sock}.Run(context.Background(), stdin, stdout)
			return 0
		}
		return 2
	case "open":
		if len(args) == 2 {
			return openPage(args[1:])
		}
	case "connect":
		return runConnect(args[1:], stdin, stdout, stderr)
	case "status":
		if len(args) == 1 {
			return runStatus(stdout, stderr)
		}
	case "lock":
		return runLock(args[1:], stdin, stdout, stderr)
	case "install", "update", "uninstall":
		return runInstall(newDeps, args[0], args[1:], stdin, stdout, stderr)
	case "plugin":
		return runPlugin(newDeps, args[1:], stdin, stdout, stderr)
	case "version":
		return runVersion(args[1:], stdout, stderr)
	case "help", "-h", "--help":
		fmt.Fprint(stdout, usage)
		return 0
	}
	fmt.Fprint(stderr, usage)
	return 2
}

// Sanitised: errors can echo control-plane text, and status.json is read back from disk.
func sayTo(w io.Writer, format string, args ...any) {
	_, _ = io.WriteString(w, display.Sprintf(format, args...))
}

func say(l *log.Logger, format string, args ...any) {
	l.Print(display.Sprintf(format, args...))
}
