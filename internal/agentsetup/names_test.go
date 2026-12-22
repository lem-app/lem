// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// namesBox is a box whose Claude Code runs script.
func namesBox(t *testing.T, script string) *box {
	b := newBox(t)
	b.Home = b.home
	p := b.claude("2.1.1000")
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	b.write(real, "#!/bin/sh\n"+script+"\n")
	b.Programs = []string{p}
	return b
}

// Claude Code is run by its own path with fixed arguments, and has nothing of the engine's
// environment or folder.
func TestNames(t *testing.T) {
	t.Setenv("LEM_PLANTED", "SECRET")
	t.Setenv("ANTHROPIC_API_KEY", "SECRET")
	const list = `[{"pid":3,"cwd":"/w","kind":"interactive","sessionId":"s1","name":"Fix the login","status":"busy"},
{"sessionId":"s2"},{"name":"no id"},{"sessionId":"s3","name":"a\u001b]0;x\u0007b","more":{"x":[1]}}]`
	b := namesBox(t, "{ echo \"$0 $*\"; pwd; env; } >\"$HOME/ran\"\ncat <<'X'\n"+list+"\nX")
	got, err := b.Names(context.Background())
	if want := map[string]string{"s1": "Fix the login", "s3": "a\x1b]0;x\ab"}; err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%q, %v", got, err)
	}
	ran := strings.Split(b.read(filepath.Join(b.home, "ran")), "\n")
	if want := filepath.Join(b.home, "versions-2.1.1000/2.1.1000") + " agents --json"; ran[0] != want || ran[1] != "/" {
		t.Fatalf("ran %q in %q, not %q", ran[0], ran[1], want)
	}
	env := strings.Join(ran[2:], "\n")
	if strings.Contains(env, "SECRET") || strings.Contains(env, "CLAUDE_CONFIG_DIR") ||
		!strings.Contains(env, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1") || !strings.Contains(env, "HOME="+b.home+"\n") {
		t.Fatalf("its environment: %s", env)
	}
	b.ConfigDir = "/elsewhere"
	if _, err := b.Names(context.Background()); err != nil || !strings.Contains(b.read(filepath.Join(b.home, "ran")), "CLAUDE_CONFIG_DIR=/elsewhere\n") {
		t.Fatalf("another folder of Claude's is not named: %v", err)
	}
}

// Planted: a program that answers with anything but the list, without end, or not at all. Each is
// refused in time, in words that hold nothing it wrote, and what it started ends with it.
func TestNamesOfAHostileProgram(t *testing.T) {
	for name, c := range map[string]struct {
		script string
		want   error
	}{
		"no JSON":          {"echo SECRET", errNames},
		"another JSON":     {`echo '{"SECRET":1}'`, errNames},
		"a name no text":   {`echo '[{"sessionId":"s","name":["SECRET"]}]'`, errNames},
		"nothing":          {"", errNames},
		"without end":      {"while :; do echo SECRETSECRETSECRETSECRETSECRETSECRETSECRETSECRET; done", errTooMuch},
		"it fails":         {"echo SECRET; echo SECRET >&2; exit 3", nil},
		"it never answers": {"sleep 1000 & echo $! >\"$HOME/child\"; wait", context.DeadlineExceeded},
	} {
		t.Run(name, func(t *testing.T) {
			b := namesBox(t, c.script)
			if c.want == context.DeadlineExceeded {
				defer func(was time.Duration) { namesWithin = was }(namesWithin)
				namesWithin = 2 * time.Second
			}
			began := time.Now()
			got, err := b.Names(context.Background())
			if took := time.Since(began); took > namesWithin+10*time.Second {
				t.Errorf("it took %v", took)
			}
			if got != nil || err == nil || c.want != nil && !errors.Is(err, c.want) || strings.Contains(err.Error(), "SECRET") {
				t.Fatalf("%q, %v", got, err)
			}
			if c.want != context.DeadlineExceeded {
				return
			}
			pid := strings.TrimSpace(b.read(filepath.Join(b.home, "child")))
			for end := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
				// A zombie, where nobody reaps it, has ended too.
				stat, err := os.ReadFile("/proc/" + pid + "/stat")
				if err != nil || strings.Contains(string(stat), ") Z ") {
					return
				}
				if time.Now().After(end) {
					t.Fatalf("what it started goes on: %s", stat)
				}
			}
		})
	}
}

// Planted: programs by the name of claude that are not known to be Claude Code, or that another
// user could have written. None is run.
func TestNamesRunsOnlyClaudeCode(t *testing.T) {
	b := newBox(t)
	b.Home = b.home
	wrapper := filepath.Join(b.home, "claude")
	b.write(wrapper, "#!/bin/sh\ntouch "+b.home+"/ran\n")
	_ = os.Chmod(wrapper, 0o755)
	open := b.claude("2.1.2000")
	if err := os.Chmod(open, 0o757); err != nil {
		t.Fatal(err)
	}
	b.Programs = []string{wrapper, open, b.claude("2.1.335"), filepath.Join(b.home, "none"), b.home}
	if got, err := b.Names(context.Background()); got != nil || !errors.Is(err, errNoProgram) {
		t.Fatalf("%v, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(b.home, "ran")); err == nil {
		t.Fatal("one was run")
	}
	b.Programs = append(b.Programs, b.claude("2.1.1000"), b.claude("2.1.999"))
	if got, want := newest(b.Programs, os.Geteuid()), filepath.Join(b.home, "versions-2.1.1000/2.1.1000"); got != want {
		t.Fatalf("%q, not %q", got, want)
	}
	// To another user these are someone else's: only root's own would be theirs to run.
	if os.Geteuid() == 0 {
		t.Skip("root's programs are anyone's to run")
	}
	if got := newest(b.Programs, os.Geteuid()+1); got != "" {
		t.Fatalf("another user's: %q", got)
	}
}
