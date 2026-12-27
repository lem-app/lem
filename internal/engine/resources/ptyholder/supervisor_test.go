// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build linux

// The supervisor against a service manager that is the test, as systemd answers: one command
// a start, "already loaded" for a unit that is there. What launchd is asked, in several
// commands, is start_darwin.go's, shown on a Mac by e2e/macos/install-test.sh.
package ptyholder

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// supervised is a supervisor whose service manager is the test: asked for a holder, it
// launches one, or does whatever the test puts in its place.
type supervised struct {
	t    *testing.T
	root string
	tc   testConfig
	sup  *Supervisor

	mu      sync.Mutex
	asked   []time.Time
	holders []*holderProc
	runs    []Info
	states  []State
	start   func() ([]byte, int, error)
	stop    context.CancelFunc
	done    chan struct{}
}

func supervise(t *testing.T, mod func(*supervised, *SupervisorConfig)) *supervised {
	t.Helper()
	root := newRoot(t)
	userManager(t, root)
	sv := &supervised{t: t, root: root, tc: baseConfig(root), done: make(chan struct{})}
	sv.start = func() ([]byte, int, error) {
		h := launch(t, root, sv.tc)
		sv.mu.Lock()
		sv.holders = append(sv.holders, h)
		sv.mu.Unlock()
		return nil, 0, nil
	}
	cfg := SupervisorConfig{
		Starter: &Starter{Self: "/opt/lem/lem", Args: []string{"pty-holder"}, Socket: sv.tc.Socket, Wait: 20 * time.Second},
		Poll:    20 * time.Millisecond, MinBackoff: 100 * time.Millisecond, MaxBackoff: 400 * time.Millisecond, Stable: time.Hour,
		Logf: t.Logf,
		OnState: func(s State) {
			sv.mu.Lock()
			sv.states = append(sv.states, s)
			sv.mu.Unlock()
		},
	}
	cfg.Starter.Run = func(context.Context, []string) ([]byte, int, error) {
		sv.mu.Lock()
		sv.asked = append(sv.asked, time.Now())
		f := sv.start
		sv.mu.Unlock()
		return f()
	}
	if mod != nil {
		mod(sv, &cfg)
	}
	sv.sup = NewSupervisor(cfg)
	sv.sup.OnRun(func(i Info) {
		sv.mu.Lock()
		sv.runs = append(sv.runs, i)
		sv.mu.Unlock()
	})
	var c context.Context
	c, sv.stop = context.WithCancel(context.Background())
	go func() { sv.sup.Run(c); close(sv.done) }()
	t.Cleanup(func() { sv.stop(); <-sv.done })
	return sv
}

func (sv *supervised) nAsked() int {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	return len(sv.asked)
}

func (sv *supervised) nRuns() int {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	return len(sv.runs)
}

func (sv *supervised) holder(i int) *holderProc {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	return sv.holders[i]
}

// The engine's supervisor starts a holder when none answers and the next one when that one is
// gone, tells of each new run, and ends without touching the holder.
func TestSupervisorStartsAndRestartsTheHolder(t *testing.T) {
	sv := supervise(t, nil)
	waitFor(t, "the first holder", func() bool { return sv.sup.State().Phase == PhaseAnswers })
	first := sv.sup.State()
	if sv.nAsked() != 1 || first.Starts != 1 || first.Info.PID != sv.holder(0).cmd.Process.Pid {
		t.Fatalf("asked %d times, state %+v", sv.nAsked(), first)
	}
	// The state is published first and the run told after it.
	waitFor(t, "word of the first run", func() bool { return sv.nRuns() == 1 })
	// A holder that answers is asked again and again, and never started over.
	time.Sleep(200 * time.Millisecond)
	if sv.nAsked() != 1 || sv.nRuns() != 1 {
		t.Fatalf("a holder that answers was started over: asked %d times, %d runs", sv.nAsked(), sv.nRuns())
	}
	// The provider reaches it, and a terminal made through it is the holder's.
	id := termID()
	p := sv.sup.Provider()
	if _, err := p.Create(ctx(t), id, resource.TerminalSpec{Cols: 80, Rows: 24}); err != nil {
		t.Fatalf("create through the supervisor's provider: %v", err)
	}

	// Killed: its terminals are gone with it, and the next holder is another run.
	_ = sv.holder(0).cmd.Process.Kill()
	<-sv.holder(0).done
	waitFor(t, "the second holder", func() bool {
		s := sv.sup.State()
		return s.Phase == PhaseAnswers && s.Info.PID != first.Info.PID
	})
	waitFor(t, "word of the second run", func() bool { return sv.nRuns() == 2 })
	second := sv.sup.State()
	if sv.nAsked() != 2 || second.Starts != 2 || sv.nRuns() != 2 {
		t.Fatalf("after a kill: asked %d times, %d runs, state %+v", sv.nAsked(), sv.nRuns(), second)
	}
	sv.mu.Lock()
	told := sv.runs[1]
	sv.mu.Unlock()
	if told.PID != second.Info.PID || told.Start != second.Info.Start {
		t.Errorf("told of run %+v, the holder is %+v", told, second.Info)
	}
	if _, _, err := sv.sup.Client().Status(ctx(t), id); CodeOf(err) != CodeNotFound {
		t.Errorf("the first holder's terminal in the second: %v", err)
	}

	// The engine ends: the holder is not its to stop.
	sv.stop()
	<-sv.done
	time.Sleep(100 * time.Millisecond)
	select {
	case <-sv.holder(1).done:
		t.Fatalf("the holder ended with its supervisor: %s", sv.holder(1).logText())
	default:
	}
	if info, err := sv.sup.Client().Hello(ctx(t)); err != nil || info.PID != second.Info.PID {
		t.Errorf("after the supervisor ended: %+v, %v", info, err)
	}
}

// A holder that cannot be started, or that dies as soon as it is, is asked for again with a
// wait that doubles up to its bound: never in a loop. The state says why, and everything that
// needs no holder goes on.
func TestSupervisorSpacesItsStarts(t *testing.T) {
	for name, start := range map[string]func(*supervised) func() ([]byte, int, error){
		"the service manager refuses": func(*supervised) func() ([]byte, int, error) {
			return func() ([]byte, int, error) { return []byte("Failed to start transient service unit: no"), 1, nil }
		},
		"the holder never answers": func(*supervised) func() ([]byte, int, error) {
			return func() ([]byte, int, error) { return nil, 0, nil }
		},
	} {
		t.Run(name, func(t *testing.T) {
			sv := supervise(t, func(sv *supervised, cfg *SupervisorConfig) {
				sv.start = start(sv)
				cfg.Starter.Wait = 30 * time.Millisecond
			})
			time.Sleep(2 * time.Second)
			sv.stop()
			<-sv.done
			sv.mu.Lock()
			asked := append([]time.Time(nil), sv.asked...)
			sv.mu.Unlock()
			// Waits of 100, 200, 400, 400... ms between starts: seven in two seconds at the
			// very most, where a loop would make hundreds.
			if len(asked) < 3 || len(asked) > 8 {
				t.Fatalf("asked the service manager %d times in two seconds", len(asked))
			}
			for i := 1; i < len(asked); i++ {
				if gap := asked[i].Sub(asked[i-1]); gap < 90*time.Millisecond {
					t.Errorf("start %d came %v after the one before", i, gap)
				}
			}
			if gap := asked[len(asked)-1].Sub(asked[len(asked)-2]); len(asked) > 4 && gap < 390*time.Millisecond {
				t.Errorf("the last two starts are %v apart: the wait did not grow", gap)
			}
			st := sv.sup.State()
			// The last start may have been cut short by the supervisor's end, and is then not counted.
			if st.Phase != PhaseDown || st.Err == "" || st.Starts < len(asked)-1 || st.Starts > len(asked) || st.NextStart.IsZero() {
				t.Errorf("state %+v", st)
			}
			if name == "the service manager refuses" && !strings.Contains(st.Err, "Failed to start transient service unit") {
				t.Errorf("the state does not say why: %q", st.Err)
			}
			if sv.nRuns() != 0 {
				t.Errorf("told of %d runs", sv.nRuns())
			}
		})
	}

	// A terminal asked for while no holder can be started gets the reason at once and makes
	// no start of its own: a hundred creates are not a hundred starts.
	sv := supervise(t, func(sv *supervised, cfg *SupervisorConfig) {
		sv.start = func() ([]byte, int, error) { return []byte("no"), 1, nil }
		cfg.MinBackoff, cfg.MaxBackoff = time.Hour, time.Hour
	})
	waitFor(t, "the first start", func() bool { return sv.nAsked() == 1 })
	waitFor(t, "the state", func() bool { return sv.sup.State().Phase == PhaseDown })
	p := sv.sup.Provider()
	for range 100 {
		_, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24})
		var re *resource.Error
		if !errors.As(err, &re) || re.Code != resource.ErrUnavailable {
			t.Fatalf("create with no holder: %v", err)
		}
	}
	if sv.nAsked() != 1 {
		t.Errorf("the service manager was asked %d times", sv.nAsked())
	}
}

// A holder that speaks another protocol version, older or newer, has the user's shells. The
// supervisor leaves it running, starts none beside it, and says which version it found.
func TestSupervisorLeavesAHolderOfAnotherVersion(t *testing.T) {
	for _, v := range []int{Version - 1, Version + 1} {
		root := newRoot(t)
		tc := baseConfig(root)
		tc.Version = v
		old := launch(t, root, tc)
		waitFor(t, "the socket", func() bool {
			_, err := (&Client{Socket: tc.Socket}).Hello(ctx(t))
			return errors.Is(err, ErrOtherVersion)
		})
		sv := supervise(t, func(sv *supervised, cfg *SupervisorConfig) {
			sv.tc = tc
			cfg.Starter.Socket = tc.Socket
			// A start, were one made, would end the old holder: the test would see it gone.
			sv.start = func() ([]byte, int, error) {
				old.stop()
				return nil, 0, nil
			}
		})
		waitFor(t, "the state", func() bool { return sv.sup.State().Phase == PhaseOtherVersion })
		time.Sleep(300 * time.Millisecond)
		st := sv.sup.State()
		if st.Phase != PhaseOtherVersion || st.Info.V != v || !strings.Contains(st.Err, "another version") {
			t.Errorf("version %d: state %+v", v, st)
		}
		if sv.nAsked() != 0 || sv.nRuns() != 0 {
			t.Errorf("version %d: the service manager was asked %d times, %d runs told", v, sv.nAsked(), sv.nRuns())
		}
		select {
		case <-old.done:
			t.Fatalf("version %d: the holder was ended", v)
		default:
		}
		_, err := sv.sup.Provider().Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24})
		var re *resource.Error
		if !errors.As(err, &re) || re.Code != resource.ErrUnavailable || !strings.Contains(re.Message, "another version of Lem") {
			t.Errorf("version %d: create: %v", v, err)
		}
		if sv.nAsked() != 0 {
			t.Errorf("version %d: a create started a holder beside the old one", v)
		}
		// Once the user has ended it, this version's holder is started.
		sv.mu.Lock()
		sv.tc.Version = 0
		sv.start = func() ([]byte, int, error) {
			h := launch(t, root, sv.tc)
			sv.mu.Lock()
			sv.holders = append(sv.holders, h)
			sv.mu.Unlock()
			return nil, 0, nil
		}
		sv.mu.Unlock()
		old.stop()
		waitFor(t, "this version's holder", func() bool { return sv.sup.State().Phase == PhaseAnswers })
		waitFor(t, "word of its run", func() bool { return sv.nRuns() == 1 })
		// Before the holders' own cleanups end them: a supervisor still running would start
		// the next one for as long as it was let.
		sv.stop()
		<-sv.done
	}
}

// What is at the socket's path is looked at before a connection is made: only a socket that
// is the user's and closed to others is connected to. The listener here counts connections,
// and must see none.
func TestClientRefusesASocketThatIsNotAHoldersOwn(t *testing.T) {
	plantListener := func(t *testing.T, path string) *atomic.Int64 {
		t.Helper()
		ln := listenUnix(t, path)
		t.Cleanup(func() { ln.Close() })
		var n atomic.Int64
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				n.Add(1)
				// What a holder would say once it has read the hello, so that a client that
				// came this far is answered.
				_, _ = c.Read(make([]byte, 4096))
				_, _ = c.Write(jsonFrame(msgOK, Info{V: Version, PID: 1, Start: 1, Emulator: true}))
				_ = c.Close()
			}
		}()
		return &n
	}
	private := func(t *testing.T) string {
		t.Helper()
		dir := filepath.Join(newRoot(t), "run")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	refused := func(t *testing.T, sock, want string, conns *atomic.Int64) {
		t.Helper()
		_, err := (&Client{Socket: sock}).Hello(ctx(t))
		if !errors.Is(err, ErrUnreachable) || !strings.Contains(err.Error(), want) {
			t.Errorf("hello: %v, want a refusal that says %q", err, want)
		}
		// The engine's supervisor refuses it the same way, and says so.
		sup := NewSupervisor(SupervisorConfig{Starter: &Starter{Self: "/opt/lem/lem", Socket: sock, Wait: 10 * time.Millisecond,
			Run: func(context.Context, []string) ([]byte, int, error) { return []byte("no"), 1, nil }}})
		if err := sup.Ensure(ctx(t)); err == nil {
			t.Error("the supervisor took the socket for a holder")
		}
		if st := sup.State(); st.Phase != PhaseDown {
			t.Errorf("the supervisor's state: %+v", st)
		}
		time.Sleep(50 * time.Millisecond)
		if n := conns.Load(); n != 0 {
			t.Errorf("%d connections were made to it", n)
		}
	}

	t.Run("as a holder leaves it", func(t *testing.T) {
		sock := filepath.Join(private(t), "holder.sock")
		conns := plantListener(t, sock)
		if err := os.Chmod(sock, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := (&Client{Socket: sock}).Hello(ctx(t)); err != nil || conns.Load() != 1 {
			t.Fatalf("the user's own socket of mode 0600: %v, %d connections", err, conns.Load())
		}
	})
	for _, mode := range []os.FileMode{0o666, 0o660, 0o604, 0o755} {
		t.Run("mode "+mode.String(), func(t *testing.T) {
			sock := filepath.Join(private(t), "holder.sock")
			conns := plantListener(t, sock)
			if err := os.Chmod(sock, mode); err != nil {
				t.Fatal(err)
			}
			refused(t, sock, "open to others", conns)
		})
	}
	t.Run("a symlink to a socket elsewhere", func(t *testing.T) {
		elsewhere := filepath.Join(private(t), "other.sock")
		conns := plantListener(t, elsewhere)
		if err := os.Chmod(elsewhere, 0o600); err != nil {
			t.Fatal(err)
		}
		sock := filepath.Join(private(t), "holder.sock")
		if err := os.Symlink(elsewhere, sock); err != nil {
			t.Fatal(err)
		}
		refused(t, sock, "not a socket", conns)
	})
	t.Run("another user's socket", func(t *testing.T) {
		sock := filepath.Join(private(t), "holder.sock")
		conns := plantListener(t, sock)
		if err := os.Chmod(sock, 0o600); err != nil {
			t.Fatal(err)
		}
		if os.Geteuid() == 0 {
			// Root can make it another user's for real; the directory stays root's own.
			if err := os.Chown(sock, 65534, -1); err != nil {
				t.Fatal(err)
			}
			refused(t, sock, "not owned by uid 0", conns)
			return
		}
		// One user cannot give a socket away, so the check is told the user is someone else.
		if err := checkSocket(sock, os.Geteuid()); err != nil {
			t.Fatalf("the user's own socket: %v", err)
		}
		if err := checkSocket(sock, os.Geteuid()+1); err == nil || !strings.Contains(err.Error(), "not owned by uid") {
			t.Errorf("a socket owned by another uid: %v", err)
		}
	})
	t.Run("a file", func(t *testing.T) {
		sock := filepath.Join(private(t), "holder.sock")
		if err := os.WriteFile(sock, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		refused(t, sock, "not a socket", new(atomic.Int64))
	})
}

// hang stops a holder that this process started and returns once every thread of it has: a signal is
// sent before it is taken, and until then the holder may still answer.
func hang(pid int) error {
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		return err
	}
	var ws syscall.WaitStatus
	if _, err := syscall.Wait4(pid, &ws, syscall.WUNTRACED, nil); err != nil {
		return err
	}
	if !ws.Stopped() {
		return fmt.Errorf("the holder ended before it stopped: %#x", ws)
	}
	return nil
}

// A holder that runs and does not answer, stopped here, still has the user's shells. It is
// never replaced: the service manager says its unit is there, and nothing else is tried. A
// terminal asked for meanwhile waits a bounded time and is told why it cannot be made.
func TestSupervisorNeverReplacesAHolderThatDoesNotAnswer(t *testing.T) {
	root := newRoot(t)
	tc := baseConfig(root)
	h := launch(t, root, tc)
	h.waitUp()
	sv := supervise(t, func(sv *supervised, cfg *SupervisorConfig) {
		sv.tc = tc
		cfg.Starter.Socket = tc.Socket
		cfg.Starter.Wait = 200 * time.Millisecond
		cfg.EnsureWait = time.Second
		sv.start = func() ([]byte, int, error) {
			return []byte("Failed to start transient service unit: Unit lem-pty-holder.service was already loaded or has a fragment file."), 1, nil
		}
	})
	waitFor(t, "the holder to be found", func() bool { return sv.sup.State().Phase == PhaseAnswers })
	pid := h.cmd.Process.Pid
	if err := hang(pid); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = h.cmd.Process.Signal(syscall.SIGCONT) }()
	// The look that finds it out takes a while. Whoever asks meanwhile is told what is known.
	if err := sv.sup.Ensure(ctx(t)); !errors.Is(err, ErrUnreachable) || !strings.Contains(err.Error(), "is not answering now") {
		t.Errorf("a holder that has just gone silent: %v", err)
	}
	waitFor(t, "the supervisor to see that it does not answer", func() bool { return sv.sup.State().Phase == PhaseDown })

	began := time.Now()
	_, err := sv.sup.Provider().Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24})
	took := time.Since(began)
	var re *resource.Error
	if !errors.As(err, &re) || re.Code != resource.ErrUnavailable || !strings.Contains(err.Error(), "holder") {
		t.Errorf("a create while the holder does not answer: %v", err)
	}
	// The hello's own wait and then the supervisor's: seconds, not the request's whole time.
	if took > 15*time.Second {
		t.Errorf("the create waited %v", took)
	}
	if err := h.cmd.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("the holder that did not answer is gone: %v", err)
	}

	// It answers again: the same run, its terminals with it, and nobody is told of a new one.
	if err := h.cmd.Process.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the holder to answer again", func() bool { return sv.sup.State().Phase == PhaseAnswers })
	// Ended first: a run is told after the state is published, and would be by then.
	sv.stop()
	<-sv.done
	if st := sv.sup.State(); st.Info.PID != pid || sv.nRuns() != 1 {
		t.Errorf("after it answered again: state %+v, told of %d runs", st, sv.nRuns())
	}
}

// With the supervisor's end nobody is left to look: one who waits for a holder is told at
// once, and one who comes later starts none while the engine is ending.
func TestSupervisorEndedStartsNoHolder(t *testing.T) {
	var asked atomic.Int64
	sv := supervise(t, func(_ *supervised, cfg *SupervisorConfig) {
		cfg.EnsureWait = time.Minute
		cfg.Starter.Run = func(c context.Context, _ []string) ([]byte, int, error) {
			asked.Add(1)
			<-c.Done()
			return nil, -1, c.Err()
		}
	})
	waitFor(t, "a start under way", func() bool { return asked.Load() == 1 })
	waiting := make(chan error, 1)
	go func() { waiting <- sv.sup.Ensure(context.Background()) }()
	select {
	case err := <-waiting:
		t.Fatalf("a caller did not wait for the look: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	sv.stop()
	<-sv.done
	select {
	case err := <-waiting:
		if !errors.Is(err, ErrUnreachable) || !strings.Contains(err.Error(), "the engine is ending") {
			t.Errorf("who waited was told: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Error("who waited still waits after the supervisor has ended")
	}
	c, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := sv.sup.Ensure(c); err == nil || !strings.Contains(err.Error(), "the engine is ending") {
		t.Errorf("who came after was told: %v", err)
	}
	if n := asked.Load(); n != 1 {
		t.Errorf("a holder was asked for %d times, the last after the supervisor had ended", n)
	}
}

// Something at the socket that refuses the hello, for a reason other than its version, is
// neither a holder to use nor an empty place to start one in. It is asked again at the
// supervisor's own pace, not in a loop.
func TestSupervisorSpacesItsLooksAtAListenerThatRefuses(t *testing.T) {
	root := newRoot(t)
	userManager(t, root)
	dir := filepath.Join(root, "run")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "holder.sock")
	ln := listenUnix(t, sock)
	defer ln.Close()
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	var conns atomic.Int64
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			conns.Add(1)
			// The hello is taken first: an answer to a peer that has not yet written is
			// a closed connection to it, not a refusal.
			_, _ = c.Read(make([]byte, 4096))
			_, _ = c.Write(jsonFrame(msgErr, errf(CodeInvalid, "not today")))
			_ = c.Close()
		}
	}()
	var asked atomic.Int64
	sup := NewSupervisor(SupervisorConfig{
		Starter: &Starter{Self: "/opt/lem/lem", Socket: sock, Wait: 10 * time.Millisecond,
			Run: func(context.Context, []string) ([]byte, int, error) { asked.Add(1); return nil, 0, nil }},
		Poll: 200 * time.Millisecond, MinBackoff: 10 * time.Millisecond, MaxBackoff: 20 * time.Millisecond,
	})
	c, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { sup.Run(c); close(done) }()
	time.Sleep(1500 * time.Millisecond)
	stop()
	<-done
	// One look a poll: eight in a second and a half at the very most.
	if n := conns.Load(); n < 2 || n > 10 {
		t.Errorf("%d looks in a second and a half, with a poll of 200 ms", n)
	}
	if asked.Load() != 0 {
		t.Errorf("a holder was asked for %d times beside a listener that refuses", asked.Load())
	}
	if st := sup.State(); st.Phase != PhaseDown || !strings.Contains(st.Err, "not today") {
		t.Errorf("state %+v", st)
	}
}

// A second holder on the socket of one that runs ends at once and leaves the first its
// socket: the lock is the first holder's for as long as it lives.
func TestASecondHolderLeavesTheFirstItsSocket(t *testing.T) {
	first := startHolder(t, nil)
	info, err := first.c.Hello(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	second := launch(t, first.root, first.cfg)
	select {
	case <-second.done:
	case <-time.After(20 * time.Second):
		t.Fatal("a second holder runs on the first one's socket")
	}
	if second.cmd.ProcessState.ExitCode() == 0 || !strings.Contains(second.logText(), "another holder has") {
		t.Errorf("the second holder: exit %d, log %q", second.cmd.ProcessState.ExitCode(), second.logText())
	}
	if again, err := first.c.Hello(ctx(t)); err != nil || again.PID != info.PID {
		t.Errorf("the first holder after the second came and went: %+v, %v", again, err)
	}
}

// restartable is a supervisor whose first holder lacks something, and which the test's service
// manager stops as systemd does, or as stop says.
func restartable(t *testing.T, mod func(*SupervisorConfig), stop func(end func()) ([]byte, int, error)) (*supervised, *atomic.Int32) {
	t.Helper()
	var stops atomic.Int32
	sv := supervise(t, func(sv *supervised, cfg *SupervisorConfig) {
		cfg.MinBackoff = time.Nanosecond
		cfg.Starter.Self = os.Args[0]
		sv.tc.NoWhose = true
		start := cfg.Starter.Run
		cfg.Starter.Run = func(c context.Context, argv []string) ([]byte, int, error) {
			if argv[0] != "systemctl" {
				return start(c, argv)
			}
			if got := strings.Join(argv, " "); got != "systemctl --user stop lem-pty-holder.service" {
				t.Errorf("asked %q", got)
			}
			stops.Add(1)
			return stop(func() {
				sv.mu.Lock()
				h := sv.holders[len(sv.holders)-1]
				sv.mu.Unlock()
				_ = h.cmd.Process.Signal(syscall.SIGTERM)
				<-h.done
				sv.tc.NoWhose = false
			})
		}
		if mod != nil {
			mod(cfg)
		}
	})
	return sv, &stops
}

func (sv *supervised) firstPID() int {
	sv.t.Helper()
	waitFor(sv.t, "the first holder", func() bool { return sv.sup.State().Phase == PhaseAnswers })
	if len(sv.sup.Lacks()) == 0 {
		sv.t.Fatal("the first holder lacks nothing")
	}
	return sv.sup.State().Info.PID
}

// Told to, the supervisor stops the unit and has the next holder answering when it returns, which no
// request beside the first or after it stops.
func TestSupervisorRestart(t *testing.T) {
	stopping, goOn := make(chan struct{}, 2), make(chan struct{})
	sv, stops := restartable(t, nil, func(end func()) ([]byte, int, error) {
		stopping <- struct{}{}
		<-goOn
		end()
		return nil, 0, nil
	})
	defer func() { sv.stop(); <-sv.done }() // before the cleanups, whose stopped holder it would replace at once
	first := sv.firstPID()
	errs := make(chan error, 2)
	c := ctx(t)
	go func() { errs <- sv.sup.Restart(c) }()
	<-stopping
	go func() { errs <- sv.sup.Restart(c) }()
	close(goOn)
	for range 2 {
		if err := <-errs; err != nil {
			t.Error(err)
		}
	}
	if err := sv.sup.Restart(c); err != nil {
		t.Errorf("asked again once the next answers: %v", err)
	}
	if st := sv.sup.State(); st.Phase != PhaseAnswers || st.Info.PID == first || stops.Load() != 1 {
		t.Fatalf("after a restart: %+v, first %d, %d stops", st, first, stops.Load())
	}
	if l := sv.sup.Lacks(); l != nil {
		t.Errorf("this release's own holder lacks %q", l)
	}
}

// A holder that could not be replaced, or that is not stopped, is left with its terminals.
func TestSupervisorRestartLeavesTheHolder(t *testing.T) {
	for name, c := range map[string]struct {
		self  string
		stops int32
		says  string
	}{
		"the engine does not know its path":    {"", 0, "absolute paths"},
		"a path systemd would rewrite":         {"/home/a$b/lem", 0, "systemd would rewrite"},
		"a binary that is gone":                {"/nonexistent/lem", 0, "no such file"},
		"the service manager does not stop it": {os.Args[0], 1, "not permitted"},
	} {
		t.Run(name, func(t *testing.T) {
			sv, stops := restartable(t, nil, func(func()) ([]byte, int, error) { return []byte("not permitted"), 1, nil })
			defer func() { sv.stop(); <-sv.done }()
			first := sv.firstPID()
			sv.sup.work.Lock()
			sv.sup.cfg.Starter.Self = c.self
			sv.sup.work.Unlock()
			err := sv.sup.Restart(ctx(t))
			if err == nil || errors.Is(err, ErrNoHolder) || !strings.Contains(err.Error(), c.says) || stops.Load() != c.stops {
				t.Errorf("%v, %d stops", err, stops.Load())
			}
			if info, err := sv.holder(0).c.Hello(ctx(t)); err != nil || info.PID != first {
				t.Errorf("the holder after it: %+v, %v", info, err)
			}
		})
	}
}

// A holder that is there and does not answer still has its terminals: they are not said to be closed.
func TestSupervisorRestartOfAHungHolder(t *testing.T) {
	for name, stops := range map[string]int32{"before the stop": 0, "after a stop that failed": 1} {
		t.Run(name, func(t *testing.T) {
			var pid int
			stop := func() {
				if err := hang(pid); err != nil {
					t.Error(err)
				}
			}
			sv, asked := restartable(t, nil, func(func()) ([]byte, int, error) { stop(); return []byte("not permitted"), 1, nil })
			defer func() { sv.stop(); <-sv.done }()
			pid = sv.firstPID()
			defer func() { _ = syscall.Kill(pid, syscall.SIGCONT) }()
			if stops == 0 {
				stop()
			}
			if err := sv.sup.Restart(ctx(t)); err == nil || errors.Is(err, ErrNoHolder) || asked.Load() != stops {
				t.Errorf("%v, %d stops", err, asked.Load())
			}
		})
	}
}

// Once the holder is stopped its terminals are closed, whatever the stop answered: that the next one
// does not come up is told apart from a holder that was left.
func TestSupervisorRestartWithoutANextHolder(t *testing.T) {
	for _, code := range []int{0, 1} {
		t.Run(fmt.Sprintf("its stop exits %d", code), func(t *testing.T) {
			var sv *supervised
			sv, _ = restartable(t, func(cfg *SupervisorConfig) { cfg.EnsureWait = 200 * time.Millisecond }, func(end func()) ([]byte, int, error) {
				end()
				sv.mu.Lock()
				sv.start = func() ([]byte, int, error) { return nil, 0, nil }
				sv.mu.Unlock()
				return nil, code, nil
			})
			defer func() { sv.stop(); <-sv.done }()
			sv.firstPID()
			if err := sv.sup.Restart(ctx(t)); !errors.Is(err, ErrNoHolder) {
				t.Error(err)
			}
		})
	}
}
