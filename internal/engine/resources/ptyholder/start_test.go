// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The engine's start of the holder, with the test standing in for the user's service manager:
// what is asked of it, that a holder which answers is left alone, and what a failure says.
// That the service manager's holder is outside the engine's control group is shown where one
// runs: e2e/installer/cases.sh and e2e/macos/install-test.sh.
func TestEnsureStartsAHolderOnlyWhenNoneAnswers(t *testing.T) {
	root := newRoot(t)
	tc := baseConfig(root)
	// A user manager's socket, as far as the check looks.
	rt := filepath.Join(root, "rt")
	if err := os.MkdirAll(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
	}
	ln := listenUnix(t, filepath.Join(rt, "systemd", "private"))
	defer ln.Close()
	t.Setenv("XDG_RUNTIME_DIR", rt)

	var asked [][]string
	s := &Starter{Self: "/opt/lem/lem", Args: []string{"pty-holder"}, Socket: tc.Socket, Wait: 20 * time.Second}
	s.Run = func(_ context.Context, argv []string) ([]byte, int, error) {
		asked = append(asked, argv)
		launch(t, root, tc)
		return nil, 0, nil
	}
	if err := s.Ensure(ctx(t)); err != nil {
		t.Fatalf("ensure with no holder: %v", err)
	}
	if len(asked) != 1 {
		t.Fatalf("the service manager was asked %d times: %q", len(asked), asked)
	}
	if runtimeIsLinux {
		want := []string{"systemd-run", "--user", "--collect", "--quiet", "--unit=lem-pty-holder",
			"--description=Lem terminals", "--property=OOMPolicy=continue", "--", "/opt/lem/lem", "pty-holder", tc.Socket}
		if !slices.Equal(asked[0], want) {
			t.Errorf("asked of systemd:\n%q\nwant\n%q", asked[0], want)
		}
	}
	if err := s.Ensure(ctx(t)); err != nil || len(asked) != 1 {
		t.Errorf("ensure with a holder that answers: %v, asked %d times", err, len(asked))
	}

	// A start that fails says so at once; one that is taken and never answers says so after
	// the wait. Neither falls back to running the holder as the engine's own child.
	none := &Starter{Self: "/opt/lem/lem", Socket: baseConfig(newRoot(t)).Socket, Wait: 300 * time.Millisecond}
	none.Run = func(context.Context, []string) ([]byte, int, error) {
		return []byte("Failed to start transient service unit: no"), 1, nil
	}
	if err := none.Ensure(ctx(t)); err == nil || !strings.Contains(err.Error(), "not started") {
		t.Errorf("ensure when the start fails: %v", err)
	}
	none.Run = func(context.Context, []string) ([]byte, int, error) { return nil, 0, nil }
	if err := none.Ensure(ctx(t)); err == nil || !strings.Contains(err.Error(), "no answer") {
		t.Errorf("ensure when nothing comes up: %v", err)
	}
	none.Run = func(context.Context, []string) ([]byte, int, error) { return nil, -1, errors.New("exec: not found") }
	if err := none.Ensure(ctx(t)); err == nil {
		t.Error("ensure when the service manager's tool is missing")
	}
	rel := &Starter{Self: "lem", Socket: none.Socket}
	if err := rel.Ensure(ctx(t)); err == nil {
		t.Error("a relative path for the holder's binary was taken")
	}
}

func TestLaunchdPlist(t *testing.T) {
	got := string(launchdPlist("gg.lem.holder", []string{"/Users/a&b/lem", "pty-holder", "/Users/a&b/run/holder/holder.sock"}, "/Users/a&b/state/holder.log"))
	for _, want := range []string{
		"<key>Label</key><string>gg.lem.holder</string>",
		"<string>/Users/a&amp;b/lem</string>\n    <string>pty-holder</string>\n    <string>/Users/a&amp;b/run/holder/holder.sock</string>",
		"<key>RunAtLoad</key><true/>",
		"<key>ProcessType</key><string>Interactive</string>",
		"<key>LEM_LOG_FILE</key><string>/Users/a&amp;b/state/holder.log</string>",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("the job description lacks %q:\n%s", want, got)
		}
	}
	// Restarted by launchd, a holder would come back without its shells and the engine would
	// not know when.
	if strings.Contains(got, "KeepAlive") {
		t.Errorf("the job is kept alive:\n%s", got)
	}
}

func TestLaunchdRow(t *testing.T) {
	list := []byte("PID\tStatus\tLabel\n-\t0\tgg.lem.holder\n812\t0\tgg.lem.engine\n-\t-9\tcom.apple.x\n")
	for label, want := range map[string][2]bool{
		"gg.lem.holder": {true, false}, "gg.lem.engine": {true, true}, "gg.lem": {false, false},
	} {
		if loaded, running := launchdRow(list, label); loaded != want[0] || running != want[1] {
			t.Errorf("%s: loaded %v, running %v", label, loaded, running)
		}
	}
}
