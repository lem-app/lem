// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Starter starts the holder for the engine, as a service of its own under the user's service
// manager: a child of the engine would be in the engine's process group and control group, and
// would end with every engine restart, taking the shells along. There is no fallback to a
// plain child: without a service manager the holder is not started.
type Starter struct {
	// The binary and the arguments that run a holder; the socket's path is added last.
	Self string
	Args []string
	// Where that holder will listen.
	Socket string
	// The service's name; "" is the platform's.
	Name string
	// macOS only, where a job's output goes nowhere unless the job opens a file for it: the
	// file the holder is told to log to, by the variable the engine's own job is told by.
	// Elsewhere the service manager keeps the holder's output. "" is no file.
	LogFile string
	// How long the holder may take to answer; 0 is ten seconds.
	Wait time.Duration
	// Runs a command of the service manager; nil runs it for real.
	Run func(ctx context.Context, argv []string) (out []byte, code int, err error)
}

func (s *Starter) name() string {
	if s.Name != "" {
		return s.Name
	}
	return defaultName
}

func (s *Starter) command() []string {
	return append(append([]string{s.Self}, s.Args...), s.Socket)
}

func (s *Starter) run(ctx context.Context, argv ...string) ([]byte, int, error) {
	if s.Run != nil {
		return s.Run(ctx, argv)
	}
	out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return out, ee.ExitCode(), nil
	}
	if err != nil {
		return out, -1, err
	}
	return out, 0, nil
}

// Ensure returns once a holder answers on the socket, starting one if none does. A holder that
// answers is never replaced or restarted, whatever it says: its shells are the user's work.
// One that answers in another protocol version is ErrOtherVersion: it is left running, none
// is started beside it, and the caller is told so that it can say what must happen first.
func (s *Starter) Ensure(ctx context.Context) error {
	c := &Client{Socket: s.Socket}
	answers := func() error {
		// Its own short wait: a holder that is there and does not answer must not hold
		// whoever asked for as long as a request may take.
		hctx, cancel := context.WithTimeout(ctx, helloWait)
		_, err := c.Hello(hctx)
		cancel()
		if err != nil && !errors.Is(err, ErrUnreachable) && !errors.Is(err, ErrOtherVersion) {
			return nil
		}
		return err
	}
	switch err := answers(); {
	case err == nil:
		return nil
	case errors.Is(err, ErrOtherVersion):
		return err
	}
	if err := s.check(); err != nil {
		return fmt.Errorf("holder: not started: %w", err)
	}
	startErr := s.start(ctx)
	wait := s.Wait
	if wait <= 0 {
		wait = 10 * time.Second
	}
	deadline := time.Now().Add(wait)
	for {
		err := answers()
		if err == nil {
			return nil
		}
		if errors.Is(err, ErrOtherVersion) {
			return err
		}
		if startErr != nil && !errors.Is(startErr, errStarting) {
			return fmt.Errorf("holder: not started: %w", startErr)
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return fmt.Errorf("holder: started, and no answer on %s after %v: %w", s.Socket, wait, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// check is what of a start can be known before it.
func (s *Starter) check() error {
	if !filepath.IsAbs(s.Self) || !filepath.IsAbs(s.Socket) {
		return fmt.Errorf("%q and %q must be absolute paths", s.Self, s.Socket)
	}
	return s.checkPlatform()
}

// The service manager already has the holder's service: it is coming up, or it is there and
// does not answer. Either way it is waited for and never started over.
var errStarting = errors.New("the holder's service is there already")

// The service's name under each service manager, for whatever stops or reports it.
const (
	SystemdUnit  = "lem-pty-holder"
	LaunchdLabel = "gg.lem.holder"
)

// LogFileEnv names the file a holder under launchd logs to. The command that runs the holder
// takes it out of the environment before any shell is started.
const LogFileEnv = "LEM_LOG_FILE"

// A launchd job description that runs argv once, now, as a job of its own. No KeepAlive: a
// holder that ended took its shells with it, and the engine, which must learn of it, starts
// the next one. The job is given no user, group or session of its own: it runs as whoever
// loaded it, with what that user has and nothing more.
func launchdPlist(label string, argv []string, logFile string) []byte {
	var b bytes.Buffer
	esc := func(s string) string {
		var e bytes.Buffer
		_ = xml.EscapeText(&e, []byte(s))
		return e.String()
	}
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + esc(label) + `</string>
  <key>ProgramArguments</key>
  <array>
`)
	for _, a := range argv {
		b.WriteString("    <string>" + esc(a) + "</string>\n")
	}
	// Interactive: the user's shells and builds run here, without background throttling.
	b.WriteString(`  </array>
  <key>EnvironmentVariables</key>
  <dict><key>LC_CTYPE</key><string>UTF-8</string>`)
	if logFile != "" {
		b.WriteString("<key>" + LogFileEnv + "</key><string>" + esc(logFile) + "</string>")
	}
	b.WriteString(`</dict>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`)
	return b.Bytes()
}

// systemd puts a variable's value in place of "$NAME" and "${NAME}" in the arguments of a
// command it is asked to run, and the option that turns that off is newer than the systemd
// Lem runs on. A path with the sign in it could then name another file than the one that was
// checked, so no holder is started on one. A "%" is refused with it: it is the sign systemd
// rewrites in a unit's settings, and no path of Lem's has a use for one.
func checkCommand(argv []string) error {
	for _, a := range argv {
		if strings.ContainsAny(a, "$%") {
			return fmt.Errorf("%q holds a $ or a %%, which systemd would rewrite", a)
		}
	}
	return nil
}

// systemd-run's own environment is not the unit's, so nothing of the engine's reaches the
// shells; nor do the engine unit's restrictions, which bind what the engine forks and not
// what the user manager does. OOMPolicy: with the default, one process the kernel kills for
// memory in any terminal would stop the unit, and with it every terminal.
//
// The setting is as old as the behaviour it turns off, systemd 243. An older systemd refuses
// the property, and has no such policy to turn off: there the unit is asked for without it.
func systemdRunArgv(unit string, command []string, oomPolicy bool) []string {
	argv := []string{"systemd-run", "--user", "--collect", "--quiet", "--unit=" + unit, "--description=Lem terminals"}
	if oomPolicy {
		argv = append(argv, "--property="+oomProperty)
	}
	return append(append(argv, "--"), command...)
}

const oomProperty = "OOMPolicy=continue"

// The job's row in `launchctl list`, a table of PID, last exit status and label: loaded when
// it has a row, running when the row has a PID.
func launchdRow(list []byte, label string) (loaded, running bool) {
	for _, line := range strings.Split(string(list), "\n") {
		f := strings.Split(line, "\t")
		if len(f) == 3 && f[2] == label {
			return true, f[0] != "-" && f[0] != ""
		}
	}
	return false, false
}
