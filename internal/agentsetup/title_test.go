// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// claudeSession writes body as what Claude Code has of its process 31.
func (b *box) claudeSession(body string) (file string) {
	b.t.Helper()
	file = filepath.Join(b.ConfigDir, "sessions", "31.json")
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		b.t.Fatal(err)
	}
	b.write(file, body)
	return file
}

const titled = `{"pid":31,"sessionId":"s1","name":"Fix the login","nameSource":"auto"}`

// The files of two versions as they were, and what Claude Code may make of them another day.
// Planted: one left behind by a process that had this number before.
func TestSessionTitle(t *testing.T) {
	const now = `{"pid":31,"sessionId":"s1","cwd":"/home/u/my-app","startedAt":1797902961354,"procStart":"276824493","version":"2.1.354","peerProtocol":1,"peerFeatures":["notify_idle"],"kind":"interactive","entrypoint":"cli","asksForConvertedSkills":null,"tmux":"a:@0.%%0","name":%q,"nameSource":%q,"nameSince":1797902971117,"status":"busy"}`
	b := newBox(t)
	if title, torn := b.SessionTitle(31, "s1"); title != "" || torn {
		t.Fatalf("no file: %q, %v", title, torn)
	}
	for _, c := range []struct {
		name, body, want string
		torn             bool
	}{
		{"before its first message", fmt.Sprintf(now, "my-app-8d", "derived"), "", false},
		{"generated", fmt.Sprintf(now, "Repair the login redirect", "auto"), "Repair the login redirect", false},
		{"by the user", fmt.Sprintf(now, "my own name", "user"), "my own name", false},
		{"by the user, 2.1.207", `{"pid":31,"sessionId":"s1","cwd":"/home/u/my-app","startedAt":1,"procStart":"2","version":"2.1.207","peerProtocol":1,"kind":"interactive","entrypoint":"cli","name":"my own name"}`, "my own name", false},
		{"other members of other types", `{"pid":31,"sessionId":"s1","name":"a","nameSource":{"by":1},"cwd":[],"status":3,"new":{"x":[1]}}`, "a", false},
		{"no name", `{"pid":31,"sessionId":"s1"}`, "", false},
		{"a name no text", `{"pid":31,"sessionId":"s1","name":["a"]}`, "", false},
		{"another process", `{"pid":32,"sessionId":"s1","name":"a"}`, "", false},
		{"a process no number", `{"pid":"31","sessionId":"s1","name":"a"}`, "", false},
		{"no process", `{"sessionId":"s1","name":"a"}`, "", false},
		{"another session", `{"pid":31,"sessionId":"s0","name":"a"}`, "", false},
		{"no session", `{"pid":31,"name":"a"}`, "", false},
		{"no object", `[{"pid":31,"sessionId":"s1","name":"a"}]`, "", false},
		{"null", `null`, "", false},
		{"torn at its end", titled[:40], "", true},
		{"torn after a longer one", titled + `ed"}`, "", true},
		{"torn at its start", ``, "", true},
	} {
		b.claudeSession(c.body)
		if title, torn := b.SessionTitle(31, "s1"); title != c.want || torn != c.torn {
			t.Errorf("%s: %q, torn %v", c.name, title, torn)
		}
	}
	b.claudeSession(`{"pid":31,"name":"a"}`)
	if title, _ := b.SessionTitle(31, ""); title != "" {
		t.Errorf("for no session: %q", title)
	}
}

// Planted: everything but a small file of the user's own at the place of Claude's, each with a
// title that is good in all else. None is read, and none holds the engine up.
func TestSessionTitleOfAnUnsafeFile(t *testing.T) {
	is := func(t *testing.T, b *box, want string) {
		t.Helper()
		got := make(chan string, 1)
		go func() {
			title, torn := b.SessionTitle(31, "s1")
			got <- fmt.Sprint(title, torn)
		}()
		select {
		case g := <-got:
			if g != fmt.Sprint(want, false) {
				t.Fatalf("%s, not %q", g, want)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("it waits")
		}
	}
	must := func(t *testing.T, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for name, plant := range map[string]func(t *testing.T, b *box, file string){
		"a link": func(t *testing.T, b *box, file string) {
			must(t, os.Rename(file, file+".real"))
			must(t, os.Symlink(file+".real", file))
		},
		"a pipe nobody writes to": func(t *testing.T, b *box, file string) {
			must(t, os.Remove(file))
			must(t, unix.Mkfifo(file, 0o600))
		},
		"a pipe with a title in it": func(t *testing.T, b *box, file string) {
			must(t, os.Remove(file))
			must(t, unix.Mkfifo(file, 0o600))
			f, err := os.OpenFile(file, os.O_RDWR, 0)
			must(t, err)
			_, err = f.WriteString(titled)
			must(t, err)
			t.Cleanup(func() { _ = f.Close() })
			// What is in it ends once the writer has gone, while it was open for the reader.
			time.AfterFunc(100*time.Millisecond, func() { _ = f.Close() })
		},
		"a folder": func(t *testing.T, b *box, file string) {
			must(t, os.Remove(file))
			must(t, os.Mkdir(file, 0o700))
		},
		"anyone's to write": func(t *testing.T, b *box, file string) { must(t, os.Chmod(file, 0o646)) },
		"too long": func(t *testing.T, b *box, file string) {
			b.write(file, titled+strings.Repeat(" ", maxSession+1-len(titled)))
		},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBox(t)
			file := b.claudeSession(titled)
			is(t, b, "Fix the login")
			plant(t, b, file)
			is(t, b, "")
		})
	}
	b := newBox(t)
	file := b.claudeSession(titled + strings.Repeat(" ", maxSession-len(titled)))
	is(t, b, "Fix the login")
	must(t, os.Chmod(file, 0o664)) // as with a umask of 002
	is(t, b, "Fix the login")
	// To another user it is someone else's.
	if title, torn := sessionTitle(b.ConfigDir, 31, "s1", os.Geteuid()+1); title != "" || torn {
		t.Fatalf("another user's: %q, %v", title, torn)
	}
}

// Planted: a file far past the size of any session's, all of it holes, so that it costs whoever
// wrote it nothing. It is no title, and no more of it is read than says so.
func TestSessionTitleReadsNoMoreThanItsLimit(t *testing.T) {
	const size = 256 << 20
	b := newBox(t)
	file := b.claudeSession(titled)
	if err := os.Truncate(file, size); err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	title, torn := b.SessionTitle(31, "s1")
	runtime.ReadMemStats(&after)
	if title != "" || torn {
		t.Fatalf("%q, %v", title, torn)
	}
	if took := after.TotalAlloc - before.TotalAlloc; took > size/16 {
		t.Fatalf("%d bytes taken to read it", took)
	}
}
