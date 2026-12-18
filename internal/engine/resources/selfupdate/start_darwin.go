// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package selfupdate

import (
	"bytes"
	"context"
	"encoding/xml"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

const launchctlPath = "/bin/launchctl"

// A job of the user's login domain, the engine's: launchd starts it, so it is in no process
// group of the engine's and stays when the update restarts the engine's job. launchd has no
// job without a description on disk; it is written to Dir, with the update's output beside it.
func (s *Starter) start(ctx context.Context, version string) error {
	if !filepath.IsAbs(s.Dir) {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", "no directory for the job")
	}
	domain := "gui/" + strconv.Itoa(os.Getuid())
	target := domain + "/" + LaunchdLabel
	out, code, err := s.run(ctx, launchctlPath, "list")
	if err != nil || code != 0 {
		return failed("launchctl list", out, code)
	}
	if loaded, running := launchdRow(out, LaunchdLabel); running {
		return errRunning
	} else if loaded {
		// An update that ended: its job is still loaded, naming the binary it ran.
		if out, code, err := s.run(ctx, launchctlPath, "bootout", target); err != nil || code != 0 {
			return failed("launchctl bootout", out, code)
		}
	}
	plist := filepath.Join(s.Dir, LaunchdLabel+".plist")
	tmp := plist + ".new"
	if err := os.WriteFile(tmp, launchdPlist(s.command(version), s.Env, filepath.Join(s.Dir, "update.log")), 0o600); err != nil {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", err.Error())
	}
	if err := os.Rename(tmp, plist); err != nil {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", err.Error())
	}
	out, code, err = s.run(ctx, launchctlPath, "bootstrap", domain, plist)
	if err != nil || code != 0 {
		return failed("launchctl bootstrap", out, code)
	}
	return nil
}

func launchdPlist(argv []string, env map[string]string, logFile string) []byte {
	esc := func(s string) string {
		var e bytes.Buffer
		_ = xml.EscapeText(&e, []byte(s))
		return e.String()
	}
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + LaunchdLabel + `</string>
  <key>ProgramArguments</key>
  <array>
`)
	for _, a := range argv {
		b.WriteString("    <string>" + esc(a) + "</string>\n")
	}
	b.WriteString("  </array>\n  <key>EnvironmentVariables</key>\n  <dict>")
	for _, k := range EnvKeys {
		if v, ok := env[k]; ok {
			b.WriteString("<key>" + k + "</key><string>" + esc(v) + "</string>")
		}
	}
	b.WriteString(`</dict>
  <key>StandardOutPath</key><string>` + esc(logFile) + `</string>
  <key>StandardErrorPath</key><string>` + esc(logFile) + `</string>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`)
	return b.Bytes()
}

// The job's row in `launchctl list`: loaded when it has a row, running when the row has a PID.
func launchdRow(list []byte, label string) (loaded, running bool) {
	for _, line := range strings.Split(string(list), "\n") {
		f := strings.Split(line, "\t")
		if len(f) == 3 && f[2] == label {
			return true, f[0] != "-" && f[0] != ""
		}
	}
	return false, false
}
