// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/pty"
)

const (
	corpusDir    = "testdata/corpus"
	manifestName = "corpus.json"
)

// A recording is the bytes a program wrote to its terminal, and the sizes
// the terminal had while it wrote them.
type recording struct {
	Name    string   `json:"name"`
	About   string   `json:"about"`
	Cols    int      `json:"cols"`
	Rows    int      `json:"rows"`
	Resizes []resize `json:"resizes,omitempty"`
	// Cuts are byte counts at which the session was idle, so the bytes up
	// to one end outside any escape sequence: the places, besides the end,
	// where a browser could attach. A resize at a cut comes after it.
	Cuts []int `json:"cuts,omitempty"`
	// The recording's length and checksum. The manifest's own checksum is
	// pinned in the test, so a recording cannot be cut short or swapped
	// without the test saying so.
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// A resize happened after At bytes of the recording.
type resize struct {
	At   int `json:"at"`
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

type manifest struct {
	Recordings []recording `json:"recordings"`
}

// loadManifest reads the manifest and holds the corpus to it: the manifest to
// its pinned checksum and to the recorder's list of sessions, each recording
// to the length and checksum the manifest gives.
func loadManifest(t testing.TB) (manifest, map[string][]byte) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(corpusDir, manifestName))
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(sha256Of(b)); got != manifestSHA256 {
		t.Fatalf("%s has sha256 %s, not the pinned %s: the corpus changed (scripts/vt-corpus.sh record prints the new value)",
			manifestName, got, manifestSHA256)
	}
	var m manifest
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("%s: %v", manifestName, err)
	}
	if len(m.Recordings) != len(sessions) {
		t.Fatalf("%s lists %d recordings, the recorder has %d sessions", manifestName, len(m.Recordings), len(sessions))
	}
	data := map[string][]byte{}
	for i, rec := range m.Recordings {
		s := sessions[i].recording
		if rec.Name != s.Name || rec.About != s.About || rec.Cols != s.Cols || rec.Rows != s.Rows {
			t.Fatalf("%s: recording %d is %q (%dx%d), the recorder's session %q (%dx%d), or its description differs",
				manifestName, i, rec.Name, rec.Cols, rec.Rows, s.Name, s.Cols, s.Rows)
		}
		d, err := os.ReadFile(filepath.Join(corpusDir, rec.Name+".rec"))
		if err != nil {
			t.Fatal(err)
		}
		if got := hex.EncodeToString(sha256Of(d)); len(d) != rec.Bytes || got != rec.SHA256 {
			t.Fatalf("%s.rec is %d bytes with sha256 %s; %s says %d and %s", rec.Name, len(d), got, manifestName, rec.Bytes, rec.SHA256)
		}
		data[rec.Name] = d
	}
	return m, data
}

func sha256Of(b []byte) []byte {
	s := sha256.Sum256(b)
	return s[:]
}

// A step types Send, or resizes the terminal; the recorder then waits until
// the program has gone quiet.
type step struct {
	send       string
	cols, rows int
}

type session struct {
	recording
	steps []step
}

func typed(lines ...string) []step {
	var s []step
	for _, l := range lines {
		s = append(s, step{send: l + "\r"})
	}
	return s
}

func keys(k string) step  { return step{send: k} }
func sized(c, r int) step { return step{cols: c, rows: r} }

func join(s ...[]step) []step {
	var out []step
	for _, x := range s {
		out = append(out, x...)
	}
	return out
}

const vim = "vim -u NONE -N -i NONE -c 'syntax on' -c 'set number mouse=a' sample.c"

// Every session is an interactive bash under a pty, in a working directory
// of its own, typed at as a person would. A full-screen program is left the
// way a person leaves it, so the bytes after each idle point are what a
// browser attached there would be sent next.
var sessions = []session{
	{
		recording: recording{Name: "shell", Cols: 120, Rows: 40,
			About: "a shell session: listings, wrapped output and a wrapped command line, tabs, a line rewritten in place, 650 rows of scrollback, a pager and an editor entered and left"},
		steps: join(typed(
			"ls --color=always -la /usr/share/zoneinfo | head -30",
			"printf '%0300d\\n' 0 | tr 0 x",
			"printf 'name\\tsize\\tkind\\nsample.c\\t1k\\tsource\\n'",
			"echo this command line is typed past the right edge of the terminal so that the shell itself has to wrap it onto a second row while it is edited",
			"for i in 10 40 70 100; do printf '\\rprogress %3d%%' $i; sleep 0.05; done; echo",
			"./lines.sh 600",
			"seq 1 200 | less",
		), []step{keys(" "), keys("G"), keys("q")}, typed(
			"grep --color=always -n i sample.c | head -20",
			vim,
		), []step{keys("/main\r"), keys(":q!\r")}, typed(
			"echo back at the prompt",
		)),
	},
	{
		recording: recording{Name: "scrollback", Cols: 120, Rows: 40,
			About: "5,600 styled lines and 57 soft-wrapped ones: more rows than the frame keeps"},
		steps: typed("./lines.sh 5600"),
	},
	{
		recording: recording{Name: "vim", Cols: 120, Rows: 40,
			About: "vim on the alternate screen over a shell with scrollback: syntax colours, line numbers, a search, typed text, a split, a page down, then quit back to the prompt"},
		steps: join(typed("./lines.sh 120", vim),
			[]step{keys("/sum\r"), keys("otyped in insert mode: 你好 🎉\x1b"), keys(":vsplit\r"), keys("\x06"), keys(":qa!\r")},
			typed("echo back at the prompt")),
	},
	{
		recording: recording{Name: "htop", Cols: 100, Rows: 30,
			About: "htop on the alternate screen over a shell with scrollback: meters, a coloured table, the function-key bar, the tree view, then quit back to the prompt"},
		steps: join(typed("./lines.sh 80", "htop"), []step{keys("t"), keys("\x1b[B\x1b[B"), keys("q")},
			typed("echo back at the prompt")),
	},
	{
		recording: recording{Name: "modes", Cols: 80, Rows: 24,
			About: "modes left set: cursor keys, keypad, bracketed paste, mouse, focus, origin and a scroll region, insert, wraparound off, tab stops, line drawing, a cursor style, a saved cursor, a hidden cursor; then, after a pause, the saved cursor restored and text written there"},
		steps: join(typed("./modes.sh; read -rs _; ./restore.sh; sleep 30"), []step{keys("\r")}),
	},
	{
		recording: recording{Name: "wide", Cols: 80, Rows: 24,
			About: "wide characters, emoji, joined and flag sequences, variation selectors, combining marks: in the open, at the right edge, soft-wrapped, styled, and before text placed by column"},
		steps: typed("./wide.sh"),
	},
	{
		recording: recording{Name: "styles", Cols: 80, Rows: 24,
			About: "the 16, 256 and truecolour colours, every text attribute alone and stacked, underline styles and colours, background erase, hyperlinks"},
		steps: typed("./styles.sh; sleep 30"),
	},
	{
		recording: recording{Name: "resize", Cols: 120, Rows: 40,
			About: "a shell resized narrower, then wider than it began, with output between: wrapped lines and wide characters reflow"},
		steps: join(typed("./lines.sh 200", "./wide.sh"), []step{sized(72, 20)},
			typed("./lines.sh 30", "echo typed at the narrow size"), []step{sized(132, 43)},
			typed("./lines.sh 20", "echo typed at the wide size")),
	},
	{
		recording: recording{Name: "resize-vim", Cols: 120, Rows: 40,
			About: "vim on the alternate screen, resized narrower while on screen so that the primary screen reflows underneath, then quit back to the prompt"},
		steps: join(typed("./lines.sh 150", vim), []step{keys("/main\r"), sized(90, 28), keys("gg"), keys(":q!\r")},
			typed("echo back at the prompt")),
	},
	{
		recording: recording{Name: "reset", Cols: 80, Rows: 24,
			About: "a soft reset under set modes, a clear that erases the scrollback, a full reset from the alternate screen, and output after each"},
		steps: typed("./reset.sh; sleep 30"),
	},
	{
		recording: recording{Name: "effects", Cols: 80, Rows: 24,
			About: "a title, the program's status record and a job's, clipboard writes ended both ways and inside coloured text, a clipboard query; then, after a pause, one more write and a new status"},
		steps: join(typed("./effects.sh; read -rs _; ./effects-after.sh; sleep 30"), []step{keys("\r")}),
	},
}

// TestRecord records the corpus again, into the directory LEM_VT_RECORD
// names. It runs in the recording image (scripts/vt-corpus.sh record), whose
// user, home and host name are fixed, so that nothing of the machine it runs
// on reaches a recording.
//
// LEM_VT_RECORD_ONLY names the sessions to record, separated by spaces; the
// others are written as the corpus has them. A recording is a live session,
// and one recorded again moves every place the test pins in it.
func TestRecord(t *testing.T) {
	out := os.Getenv("LEM_VT_RECORD")
	if out == "" {
		t.Skip("LEM_VT_RECORD names no directory")
	}
	only := strings.Fields(os.Getenv("LEM_VT_RECORD_ONLY"))
	for _, name := range only {
		if !slices.ContainsFunc(sessions, func(s session) bool { return s.Name == name }) {
			t.Fatalf("no session is named %q", name)
		}
	}
	var kept manifest
	if len(only) > 0 {
		b, err := os.ReadFile(filepath.Join(corpusDir, manifestName))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, &kept); err != nil {
			t.Fatal(err)
		}
	}
	var m manifest
	for _, s := range sessions {
		var (
			rec  recording
			data []byte
		)
		if len(only) == 0 || slices.Contains(only, s.Name) {
			rec, data = record(t, s)
		} else {
			i := slices.IndexFunc(kept.Recordings, func(r recording) bool { return r.Name == s.Name })
			if i < 0 {
				t.Fatalf("%s is not in the corpus: record it too", s.Name)
			}
			var err error
			if data, err = os.ReadFile(filepath.Join(corpusDir, s.Name+".rec")); err != nil {
				t.Fatal(err)
			}
			rec = kept.Recordings[i]
		}
		sum := sha256.Sum256(data)
		rec.Bytes, rec.SHA256 = len(data), hex.EncodeToString(sum[:])
		if err := os.WriteFile(filepath.Join(out, s.Name+".rec"), data, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %d bytes, %d resizes, %d cuts", s.Name, len(data), len(rec.Resizes), len(rec.Cuts))
		m.Recordings = append(m.Recordings, rec)
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, '\n')
	if err := os.WriteFile(filepath.Join(out, manifestName), b, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("%s: sha256 %x (manifestSHA256 in fidelity_test.go)", manifestName, sha256.Sum256(b))
}

func record(t *testing.T, s session) (recording, []byte) {
	t.Helper()
	home := os.Getenv("HOME")
	// A working directory made for this session alone: what an earlier one
	// left behind (an editor's swap file, say) would change what this one
	// shows. The same path each time, because the prompt shows it.
	work := filepath.Join(home, "w")
	if err := os.RemoveAll(work); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(work, os.DirFS(filepath.Join(home, "sessions"))); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("bash", "--noprofile", "--norc", "-i")
	cmd.Dir = work
	cmd.Env = []string{
		"TERM=xterm-256color", "LANG=C.UTF-8", "LC_ALL=C.UTF-8", "HOME=" + home, "USER=user",
		"PATH=/usr/local/bin:/usr/bin:/bin", "SHELL=/bin/bash", "HISTFILE=/dev/null",
		`PS1=\[\e[1;32m\]user@box\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ `,
	}
	f, err := pty.Start(cmd, uint16(s.Cols), uint16(s.Rows))
	if err != nil {
		t.Fatal(err)
	}
	var (
		mu   sync.Mutex
		data []byte
		last = time.Now()
	)
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 64<<10)
		for {
			n, err := f.Read(buf)
			mu.Lock()
			data = append(data, buf[:n]...)
			last = time.Now()
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	// Quiet for this long means the program has drawn what it was going to,
	// and the bytes so far end outside any escape sequence.
	const quiet = 400 * time.Millisecond
	settle := func() int {
		deadline := time.Now().Add(60 * time.Second)
		for {
			mu.Lock()
			idle, n := time.Since(last), len(data)
			mu.Unlock()
			if idle >= quiet {
				return n
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: still writing after a minute", s.Name)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	rec := s.recording
	settle()
	for _, st := range s.steps {
		if st.cols != 0 {
			at := settle()
			if err := unix.IoctlSetWinsize(int(f.Fd()), unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(st.cols), Row: uint16(st.rows)}); err != nil {
				t.Fatal(err)
			}
			rec.Resizes = append(rec.Resizes, resize{At: at, Cols: st.cols, Rows: st.rows})
		} else if _, err := f.WriteString(st.send); err != nil {
			t.Fatal(err)
		}
		// Past the gap between a key and the program's first answer to it.
		time.Sleep(150 * time.Millisecond)
		if at := settle(); len(rec.Cuts) == 0 || rec.Cuts[len(rec.Cuts)-1] != at {
			rec.Cuts = append(rec.Cuts, at)
		}
	}
	n := settle()
	for len(rec.Cuts) > 0 && rec.Cuts[len(rec.Cuts)-1] >= n {
		rec.Cuts = rec.Cuts[:len(rec.Cuts)-1]
	}
	// The shell leads the pty's session; whatever it still runs goes with it.
	syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	cmd.Process.Kill()
	f.Close()
	cmd.Wait()
	<-done
	if left, _ := filepath.Glob(filepath.Join(work, ".*.sw?")); len(left) > 0 {
		t.Fatalf("%s: left %v behind: an editor did not quit", s.Name, left)
	}
	mu.Lock()
	defer mu.Unlock()
	return rec, data[:n]
}
