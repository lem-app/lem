// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/host"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/release"
)

type installDeps struct {
	env      map[string]string
	goos     string
	euid     int
	self     string
	keys     release.KeySet
	systemd  install.Systemd
	runner   install.Runner
	host     install.Host
	clock    install.Clock
	prompt   install.Prompter
	enroller install.Enroller
	leave    func(context.Context) error
	http     *http.Client
	download string
	con      *console
}

var errTestBinary = errors.New("refusing to drive the real system from a test binary: tests inject a temporary HOME and fakes")

// Nothing below main reads the environment.
var envKeys = []string{"HOME", "USER", "PATH", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
	"TMUX", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", tokenEnv}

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

// Refuses in a test binary, so no test can reach the host's HOME or user manager.
func productionDeps(stdin io.Reader, stdout io.Writer, cmd string) (*installDeps, error) {
	if testing.Testing() {
		return nil, errTestBinary
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	r := execRunner{}
	con := openConsole(stdin, stdout, ttyOpenerFor(cmd))
	env := environment()
	// Read once; the programs this one runs have no use for a line's token.
	_ = os.Unsetenv(tokenEnv)
	return &installDeps{
		env:      env,
		goos:     installOS,
		euid:     os.Geteuid(),
		self:     self,
		keys:     release.Pinned(),
		systemd:  newSupervisor(r, layoutFrom(env)),
		runner:   r,
		host:     newHost(),
		clock:    install.RealClock{},
		prompt:   &termPrompter{in: bufio.NewReader(con.in), out: con.out, interactive: con.interactive, flush: con.flush},
		enroller: &cliEnroller{con: con, out: stdout},
		leave:    leaveAccount,
		http:     releaseClient(),
		download: os.Getenv("LEM_DOWNLOAD_URL"),
		con:      con,
	}, nil
}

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

type termPrompter struct {
	in          *bufio.Reader
	out         io.Writer
	interactive bool
	flush       func()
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

// Without a terminal, or at EOF before an answer, it is no: consent is never assumed.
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

func (p *termPrompter) ask(q string) (string, bool, error) {
	if !p.interactive {
		return "", false, nil
	}
	// Nothing typed before the question may answer it.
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

type cliEnroller struct {
	con *console
	out io.Writer
}

func (e *cliEnroller) Enroll(ctx context.Context, cp, token string) error {
	dir, err := openState()
	if err != nil {
		return err
	}
	res, err := enroll.Run(ctx, e.con.enrollConfig(cp, dir, token, e.out))
	if errors.Is(err, enroll.ErrNeedTTY) {
		return install.ErrEnrollmentNeedsTerminal
	}
	if err != nil {
		return err
	}
	for _, l := range res.Lines() {
		sayTo(e.out, "%s\n", l)
	}
	return nil
}

func leaveAccount(ctx context.Context) error {
	dir, err := openState()
	if err != nil {
		return err
	}
	err = enroll.Leave(ctx, enroll.Config{Dir: dir})
	switch {
	case errors.Is(err, enroll.ErrUnanswered):
		return fmt.Errorf("%w: %s", install.ErrLeaveUnanswered, display.Error(err))
	case err != nil:
		return errors.New(display.Error(err))
	}
	return nil
}

func (d *installDeps) installer(stdout io.Writer) *install.Installer {
	l := install.LayoutFrom(d.env)
	l.OS = d.goos
	return &install.Installer{
		Layout: l, Env: d.env, EUID: d.euid,
		Arch: runtime.GOARCH, Self: d.self, Keys: d.keys,
		Systemd: d.systemd, Runner: d.runner, Host: d.host, Prompt: d.prompt, Clock: d.clock,
		Enroll: d.enroller, Out: stdout,
		DefaultCP: enroll.DefaultCPOrigin,
		HTTP:      d.http, Download: d.download,
		Agents: agentsHere(d.env),
		Locked: lockedHere,
		Leave:  d.leave,
	}
}

// curl | sh hands lem install /dev/null as stdin; update and uninstall must not reach the
// terminal, so a script's </dev/null still answers them no.
func ttyOpenerFor(cmd string) func() (*os.File, error) {
	if cmd == "install" {
		return ttyOpener
	}
	return nil
}

type depsFunc func(stdin io.Reader, stdout io.Writer, cmd string) (*installDeps, error)

func runInstall(newDeps depsFunc, cmd string, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	from := fs.String("from", "", "a directory holding lem-release.txt, lem-release.txt.minisig and the tarball")
	var (
		iopt install.InstallOptions
		uopt install.UpdateOptions
		xopt install.UninstallOptions
	)
	switch cmd {
	case "install":
		fs.StringVar(&iopt.From, "release-dir", "", "the same as --from (install.sh passes its staging directory)")
		fs.StringVar(&iopt.CP, "cp", "", "the control plane to enrol to, e.g. https://lem.example (default: the hosted service, "+enroll.DefaultCPOrigin+")")
		fs.BoolVar(&iopt.NoEnroll, "no-enroll", false, "install, but do not enrol this machine (the engine starts once it is enrolled)")
		fs.StringVar(&iopt.CAFile, "ca-file", "", "a private CA (PEM) for a self-hosted control plane (needs --cp)")
		fs.BoolVar(&iopt.EnableLinger, "enable-linger", false, "keep Lem running after logout (loginctl enable-linger)")
		fs.BoolVar(&iopt.AcceptFormatChange, "accept-format-change", false, "over an older version: accept a persisted-format change")
		fs.BoolVar(&iopt.AllowDowngrade, "allow-downgrade", false, "over a newer version: allow it (needs an interactive yes)")
		fs.BoolVar(&iopt.Force, "force", false, "replace unit files you changed (after a yes)")
		fs.BoolVar(&iopt.NoPlugin, "no-plugin", false, "do not add Lem's plugin to the coding agents on this machine, now or in an update")
	case "update":
		fs.StringVar(&uopt.Version, "version", "", "with --from: the release there must be this version; without: fetch this release (vX.Y.Z), not the latest")
		fs.BoolVar(&uopt.Check, "check", false, "report the latest release (or the one in --from) against the installed one")
		fs.BoolVar(&uopt.Rollback, "rollback", false, "roll back to the previous version")
		fs.BoolVar(&uopt.AllowDowngrade, "allow-downgrade", false, "allow an older release (needs an interactive yes)")
		fs.BoolVar(&uopt.AcceptFormatChange, "accept-format-change", false, "accept an update that changes a persisted format (no automatic rollback)")
	case "uninstall":
		fs.BoolVar(&xopt.Yes, "yes", false, "confirm without a prompt")
		fs.BoolVar(&xopt.PurgeState, "purge-state", false, "also rename the engine's state directory aside (nothing is deleted)")
		fs.BoolVar(&xopt.DisableLinger, "disable-linger", false, "disable linger, if this installer enabled it")
		fs.BoolVar(&xopt.RemoveFromAccount, "remove-from-account", false, "remove this machine from your Lem account too, without asking")
		fs.BoolVar(&xopt.KeepInAccount, "keep-in-account", false, "leave this machine in your Lem account, without asking")
	}
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	if xopt.RemoveFromAccount && xopt.KeepInAccount {
		sayTo(stderr, "lem uninstall: --remove-from-account and --keep-in-account are opposites; pass one\n")
		return 2
	}
	d, err := newDeps(stdin, stdout, cmd)
	if err != nil {
		sayTo(stderr, "lem %s: %v\n", cmd, err)
		return 1
	}
	if cmd == "install" {
		iopt.Token = d.env[tokenEnv]
		if err := checkInstallFlags(&iopt); err != nil {
			sayTo(stderr, "lem install: %v\n", err)
			return 2
		}
	}
	in := d.installer(stdout)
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
		// Installed and waiting on one step: its own exit status, so install.sh can tell it from a failure.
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

// Each line is sanitised on its own (errors may carry control-plane text), so a command to
// run keeps a line of its own.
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

const exitEnrollPending = 3

// --ca-file needs an explicit --cp: a private CA is never for the hosted service.
func checkInstallFlags(o *install.InstallOptions) error {
	if o.CP != "" {
		cp, err := cpFlag(o.CP)
		if err != nil {
			return err
		}
		o.CP = cp
	}
	if o.NoEnroll && (o.CP != "" || o.Token != "") {
		return errors.New("--no-enroll cannot be combined with --cp or a line's token")
	}
	if o.CAFile != "" && o.CP == "" {
		return errors.New("--ca-file needs --cp: a private CA is for a self-hosted control plane, never the default (the hosted service, " +
			enroll.DefaultCPOrigin + "); pass --cp https://<your control plane> with it")
	}
	return nil
}

// Absolute, so the installer recognises install.sh's staging directory as this run's.
func absDir(p string) (string, error) {
	if p == "" {
		return "", nil
	}
	return filepath.Abs(p)
}

func runVersion(args []string, stdout, stderr io.Writer) int {
	ks := release.Pinned()
	switch {
	case len(args) == 0:
		v := releaseVersion()
		if v == "" {
			v = "unknown"
		}
		fmt.Fprintf(stdout, "lem %s (commit %s)\n", v, commit)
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
	case len(args) == 1 && args[0] == "--protocol":
		for _, v := range host.Offered() {
			fmt.Fprintln(stdout, v)
		}
	default:
		fmt.Fprint(stderr, usage)
		return 2
	}
	return 0
}

// lock and state are the schemas every engine writes; the reads entries are the newest it reads, which
// the rollback floor compares with the schema on disk.
func formats() []release.Format {
	return []release.Format{
		{Kind: "enrollment", Schema: devstate.EnrollmentSchema},
		{Kind: "install", Schema: install.RecordSchema},
		{Kind: "lock", Schema: gate.FileSchema},
		{Kind: "lock" + release.ReadsSuffix, Schema: gate.RosterSchema},
		{Kind: "state", Schema: state.ReleaseSchema},
		{Kind: "state" + release.ReadsSuffix, Schema: state.SchemaVersion},
	}
}
