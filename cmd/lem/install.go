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

package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/release"
)

// installDeps is everything `lem install|update|uninstall` takes from the
// process and the system (ADR-0005 §6.1). productionDeps builds it from
// the real environment; tests build it from a temporary HOME and fakes.
type installDeps struct {
	env      map[string]string
	goos     string // the installer's Layout.OS (installOS); tests leave it "" (Linux)
	euid     int
	self     string
	keys     release.KeySet
	systemd  install.Systemd
	runner   install.Runner
	host     install.Host
	clock    install.Clock
	prompt   install.Prompter
	enroller func(issuer, account, tenant string) install.Enroller
	http     *http.Client // fetches releases (lem update without --from)
	download string       // LEM_DOWNLOAD_URL: a mirror directory, https only
	con      *console     // where questions are asked; nil in tests (prompt is a fake)
}

// errTestBinary: the real system is never driven from a test binary.
var errTestBinary = errors.New("refusing to drive the real system from a test binary (ADR-0005 §11.1): tests inject a temporary HOME and fakes")

// envKeys are the variables the installer is given; nothing below main
// reads the environment.
var envKeys = []string{"HOME", "USER", "PATH", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
	"TMUX"} // TMUX: on macOS, whether this runs in a Lem terminal (ADR-0008 §6.1)

// layoutFrom is the installer's layout on this platform.
func layoutFrom(env map[string]string) install.Layout {
	l := install.LayoutFrom(env)
	l.OS = installOS
	return l
}

func environment() map[string]string {
	env := map[string]string{}
	for _, k := range envKeys {
		if v, ok := os.LookupEnv(k); ok {
			env[k] = v
		}
	}
	return env
}

// productionDeps is the real system. In a test binary it refuses, so no
// test can reach the host's HOME or user manager through it.
func productionDeps(stdin io.Reader, stdout io.Writer, cmd string) (*installDeps, error) {
	if testing.Testing() {
		return nil, errTestBinary
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	r := execRunner{}
	// The console lives as long as the process. lem install asks on the
	// controlling terminal when stdin is not one (curl | sh, ADR-0005
	// §6.2); lem update and lem uninstall keep the old rule, so that a
	// script's </dev/null still means no.
	con := openConsole(stdin, stdout, ttyOpenerFor(cmd))
	env := environment()
	return &installDeps{
		env:     env,
		goos:    installOS,
		euid:    os.Geteuid(),
		self:    self,
		keys:    release.Pinned(),
		systemd: newSupervisor(r, layoutFrom(env)),
		runner:  r,
		host:    newHost(),
		clock:   install.RealClock{},
		prompt:  &termPrompter{in: bufio.NewReader(con.in), out: con.out, interactive: con.interactive, flush: con.flush},
		enroller: func(issuer, account, tenant string) install.Enroller {
			return &cliEnroller{con: con, issuer: issuer, account: account, tenant: tenant}
		},
		http:     releaseClient(),
		download: os.Getenv("LEM_DOWNLOAD_URL"),
		con:      con,
	}, nil
}

// releaseClient fetches releases: system roots, the environment's proxy,
// bounded waits. The installer itself keeps redirects on https and bounds
// every body (internal/install/fetch.go).
func releaseClient() *http.Client {
	return &http.Client{
		Timeout: 30 * time.Minute,
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			TLSHandshakeTimeout:   30 * time.Second,
			ResponseHeaderTimeout: 60 * time.Second,
			ForceAttemptHTTP2:     true,
		},
	}
}

// execRunner runs real commands. It refuses inside a test binary: Go tests
// never execute systemctl, loginctl or systemd-run (§11.1).
type execRunner struct{}

func (execRunner) Run(ctx context.Context, argv []string) ([]byte, []byte, int, error) {
	if testing.Testing() {
		return nil, nil, -1, errTestBinary
	}
	var out, errOut bytes.Buffer
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return out.Bytes(), errOut.Bytes(), ee.ExitCode(), nil
	}
	if err != nil {
		return nil, nil, -1, err
	}
	return out.Bytes(), errOut.Bytes(), 0, nil
}

// termPrompter asks on the terminal; without one every answer is no.
type termPrompter struct {
	in          *bufio.Reader
	out         io.Writer
	interactive bool
	flush       func() // discards typed-ahead input on the terminal; nil: nothing to flush
}

func (p *termPrompter) Interactive() bool { return p.interactive }

func (p *termPrompter) Confirm(q string) (bool, error) {
	if !p.interactive {
		return false, nil
	}
	a, err := p.Ask(q + " [y/N] ")
	a = strings.ToLower(strings.TrimSpace(a))
	return a == "y" || a == "yes", err
}

// ConfirmDefaultYes asks a question whose recommended answer is yes: an
// empty answer (Enter) is yes, "n" or "no" is no. Anything else asks once
// more, and is no the second time. Without a terminal, or when the
// terminal closes before an answer, it is no: consent is never assumed
// without a person there to give it.
func (p *termPrompter) ConfirmDefaultYes(q string) (bool, error) {
	if !p.interactive {
		return false, nil
	}
	prompt := q + " [Y/n] "
	for try := 0; try < 2; try++ {
		a, eof, err := p.ask(prompt)
		if err != nil || (eof && a == "") {
			return false, err
		}
		switch strings.ToLower(a) {
		case "", "y", "yes":
			return true, nil
		case "n", "no":
			return false, nil
		}
		prompt = "Please answer y or n. " + q + " [Y/n] "
	}
	return false, nil
}

func (p *termPrompter) Ask(q string) (string, error) {
	a, _, err := p.ask(q)
	return a, err
}

// ask is Ask that also says whether the input ended (EOF) before a newline.
func (p *termPrompter) ask(q string) (string, bool, error) {
	if !p.interactive {
		return "", false, nil
	}
	// Nothing typed before the question answers it: not what was typed
	// while the release downloaded, nor a second "yes" at the consent
	// (ADR-0002 App. B, as for the consent itself).
	if p.flush != nil {
		p.flush()
	}
	_, _ = p.in.Discard(p.in.Buffered())
	fmt.Fprint(p.out, q)
	line, err := p.in.ReadString('\n')
	eof := errors.Is(err, io.EOF)
	if eof {
		err = nil
	}
	return strings.TrimSpace(line), eof, err
}

// cliEnroller is the `lem enroll` flow, unchanged (ADR-0005 §7), asked on
// the install's console.
type cliEnroller struct {
	con                     *console
	issuer, account, tenant string
}

func (e *cliEnroller) Enroll(ctx context.Context, cp string) error {
	dir, err := openState()
	if err != nil {
		return err
	}
	_, err = enroll.Run(ctx, e.con.enrollConfig(cp, dir, e.issuer, e.account, e.tenant))
	return e.mapErr(err)
}

// mapErr turns the enroll flow's outcomes the installer tells apart into
// its own: no terminal to confirm on (one step left), and the approver not
// accepted here (a failure that says so).
func (e *cliEnroller) mapErr(err error) error {
	switch {
	case errors.Is(err, enroll.ErrNeedExpect):
		return install.ErrEnrollmentNeedsConsent
	case errors.Is(err, enroll.ErrDeclined):
		return install.ErrEnrollmentDeclined
	}
	return err
}

func (d *installDeps) installer(stdout io.Writer, issuer, account, tenant string) *install.Installer {
	l := install.LayoutFrom(d.env)
	l.OS = d.goos
	return &install.Installer{
		Layout: l, Env: d.env, EUID: d.euid,
		Arch: runtime.GOARCH, Version: version, Self: d.self, Keys: d.keys,
		Systemd: d.systemd, Runner: d.runner, Host: d.host, Prompt: d.prompt, Clock: d.clock,
		Enroll: d.enroller(issuer, account, tenant), Out: stdout,
		DefaultCP: enroll.DefaultCPOrigin,
		HTTP:      d.http, Download: d.download,
	}
}

// ttyOpenerFor is how a command may reach the controlling terminal:
// lem install may (curl | sh hands it /dev/null as stdin, ADR-0005 §6.2);
// lem update and lem uninstall may not, so that a script's </dev/null
// still answers their questions no.
func ttyOpenerFor(cmd string) func() (*os.File, error) {
	if cmd == "install" {
		return ttyOpener
	}
	return nil
}

type depsFunc func(stdin io.Reader, stdout io.Writer, cmd string) (*installDeps, error)

// runInstall dispatches lem install, update and uninstall.
func runInstall(newDeps depsFunc, cmd string, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	from := fs.String("from", "", "a directory holding lem-release.txt, lem-release.txt.minisig and the tarball")
	var (
		iopt                    install.InstallOptions
		uopt                    install.UpdateOptions
		xopt                    install.UninstallOptions
		issuer, account, tenant string
	)
	switch cmd {
	case "install":
		fs.StringVar(&iopt.From, "release-dir", "", "the same as --from (install.sh passes its staging directory)")
		fs.StringVar(&iopt.CP, "cp", "", "the control plane to enrol to, e.g. https://lem.example (default: the hosted service, "+enroll.DefaultCPOrigin+")")
		fs.BoolVar(&iopt.NoEnroll, "no-enroll", false, "install, but do not enrol this machine (the engine starts once it is enrolled)")
		fs.StringVar(&issuer, "expect-issuer", "", "unattended enrollment: the approver's identity provider")
		fs.StringVar(&account, "expect-account", "", "unattended enrollment: the approver's verified email")
		fs.StringVar(&tenant, "expect-tenant", "", "unattended enrollment, optional: the tenant ID")
		fs.StringVar(&iopt.CAFile, "ca-file", "", "a private CA (PEM) for a self-hosted control plane (needs --cp)")
		fs.BoolVar(&iopt.EnableLinger, "enable-linger", false, "keep Lem running after logout (loginctl enable-linger)")
		fs.BoolVar(&iopt.AcceptFormatChange, "accept-format-change", false, "over an older version: accept a persisted-format change")
		fs.BoolVar(&iopt.AllowDowngrade, "allow-downgrade", false, "over a newer version: allow it (needs an interactive yes)")
		fs.BoolVar(&iopt.Force, "force", false, "replace unit files you changed (after a yes)")
	case "update":
		fs.StringVar(&uopt.Version, "version", "", "with --from: the release there must be this version; without: fetch this release (vX.Y.Z), not the latest")
		fs.BoolVar(&uopt.Check, "check", false, "report the latest release (or the one in --from) against the installed one")
		fs.BoolVar(&uopt.Rollback, "rollback", false, "roll back to the previous version")
		fs.BoolVar(&uopt.AllowDowngrade, "allow-downgrade", false, "allow an older release (needs an interactive yes)")
		fs.BoolVar(&uopt.AcceptFormatChange, "accept-format-change", false, "accept an update that changes a persisted format (no automatic rollback)")
		fs.BoolVar(&uopt.RestartTerminals, "restart-terminals", false, "restart the terminal server if its unit or tmux.conf changed (ends every terminal)")
	case "uninstall":
		fs.BoolVar(&xopt.Yes, "yes", false, "confirm without a prompt")
		fs.BoolVar(&xopt.PurgeState, "purge-state", false, "also rename the engine's state directory aside (nothing is deleted)")
		fs.BoolVar(&xopt.DisableLinger, "disable-linger", false, "disable linger, if this installer enabled it")
	}
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	if cmd == "install" {
		if err := checkInstallFlags(&iopt, issuer, account, tenant); err != nil {
			sayTo(stderr, "lem install: %v\n", err)
			return 2
		}
	}
	d, err := newDeps(stdin, stdout, cmd)
	if err != nil {
		sayTo(stderr, "lem %s: %v\n", cmd, err)
		return 1
	}
	in := d.installer(stdout, issuer, account, tenant)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if d.con != nil {
		d.con.interruptOn(ctx)
	}
	switch cmd {
	case "install":
		if iopt.From == "" {
			iopt.From = *from
		}
		if iopt.From, err = absDir(iopt.From); err == nil {
			err = in.Install(ctx, iopt)
		}
	case "update":
		if uopt.From, err = absDir(*from); err == nil {
			err = in.Update(ctx, uopt)
		}
	case "uninstall":
		err = in.Uninstall(ctx, xopt)
	}
	if errors.Is(err, install.ErrEnrollPending) {
		// Installed, waiting for one step the person takes: an expected
		// state, not a failure, and its own status (exitEnrollPending)
		// so that install.sh and scripts can tell it apart.
		sayTo(stdout, "\n")
		printRefusal(stdout, "", err)
		return exitEnrollPending
	}
	if err != nil {
		printRefusal(stderr, "lem "+cmd+": ", err)
		return 1
	}
	return 0
}

// printRefusal prints an installer error line by line: each line is
// sanitised on its own (an enrollment error may carry the control plane's
// text), so a command to run keeps a line of its own.
func printRefusal(w io.Writer, prefix string, err error) {
	text := err.Error()
	var r *install.Refusal
	if errors.As(err, &r) && r.Fix != "" {
		text = r.What + "\n  " + r.Fix
	}
	for i, l := range strings.Split(text, "\n") {
		if i == 0 {
			l = prefix + l
		}
		sayTo(w, "%s\n", l)
	}
}

// exitEnrollPending is lem install's status when Lem is installed and the
// machine is not enrolled yet (ADR-0005 §6.2): what it printed is the one
// command that finishes it. Any other non-zero status is a failure.
const exitEnrollPending = 3

// checkInstallFlags checks lem install's control-plane flags before
// anything runs. --cp is an https origin (one trailing slash dropped);
// without it an unenrolled machine is enrolled to the hosted service
// (enroll.DefaultCPOrigin), and an enrolled one stays where it is.
// --ca-file needs an explicit --cp: a private CA is for a self-hosted
// control plane, never the hosted service. --no-enroll takes no
// enrollment flag.
func checkInstallFlags(o *install.InstallOptions, issuer, account, tenant string) error {
	if o.CP != "" {
		cp, err := cpFlag(o.CP)
		if err != nil {
			return err
		}
		o.CP = cp
	}
	if o.NoEnroll && (o.CP != "" || issuer != "" || account != "" || tenant != "") {
		return errors.New("--no-enroll cannot be combined with --cp, --expect-issuer, --expect-account or --expect-tenant")
	}
	if o.CAFile != "" && o.CP == "" {
		return errors.New("--ca-file needs --cp: a private CA is for a self-hosted control plane, never the default (the hosted service, " +
			enroll.DefaultCPOrigin + "); pass --cp https://<your control plane> with it")
	}
	return nil
}

// absDir makes a --from or --release-dir path absolute, so the installer
// recognises install.sh's staging directory as this run's (ADR-0005 §6.2
// runs `.staging-…/lem install --release-dir .staging-…`).
func absDir(p string) (string, error) {
	if p == "" {
		return "", nil
	}
	return filepath.Abs(p)
}

// runVersion is `lem version [--keys | --formats]`: --keys prints the
// pinned release key IDs, one per line (R-10, R-11); --formats prints the
// manifest format lines this binary's persisted files have (§5.2), for the
// release build.
func runVersion(args []string, stdout, stderr io.Writer) int {
	ks := release.Pinned()
	switch {
	case len(args) == 0:
		fmt.Fprintf(stdout, "lem %s (commit %s)\n", version, commit)
		ids := ks.IDs()
		if len(ids) == 0 {
			ids = []string{"none (a development build: it verifies no release)"}
		}
		fmt.Fprintf(stdout, "release keys: %s\n", strings.Join(ids, " "))
		if release.TestKeysBuild() {
			fmt.Fprintln(stdout, "TEST BUILD: pins test keys only; never distribute it")
		}
	case len(args) == 1 && args[0] == "--keys":
		for _, id := range ks.IDs() {
			fmt.Fprintln(stdout, id)
		}
	case len(args) == 1 && args[0] == "--formats":
		for _, f := range formats() {
			fmt.Fprintf(stdout, "format %s %d\n", f.Kind, f.Schema)
		}
	default:
		fmt.Fprint(stderr, usage)
		return 2
	}
	return 0
}

// formats are the persisted files under the format rule and the schema
// this binary writes for each (ADR-0005 §8.3), as the release's manifest
// states them; state.json's is the one every engine writes
// (state.ReleaseSchema), and statereads the newest it reads
// (state.SchemaVersion: schema 2 once it holds a share, 3 an app's), which the
// rollback floor compares with the schema on disk (release.Manifest.Reads,
// ADR-0010 §16 item 10).
func formats() []release.Format {
	return []release.Format{
		{Kind: "enrollment", Schema: devstate.EnrollmentSchema},
		{Kind: "install", Schema: install.RecordSchema},
		{Kind: "state", Schema: state.ReleaseSchema},
		{Kind: "state" + release.ReadsSuffix, Schema: state.SchemaVersion},
	}
}
