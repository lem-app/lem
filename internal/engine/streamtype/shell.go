package streamtype

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	ptylib "github.com/aymanbagabas/go-pty"
	"golang.org/x/term"

	"github.com/lem-app/lem/internal/engine/bytestream"
	"github.com/lem-app/lem/internal/engine/protocol"
)

const (
	mirrorPrefix = "│ "
	ansiDim      = "\x1b[2m"
	ansiReset    = "\x1b[0m"
)

// Package scope: each peer has its own ShellHandler, and MaxConcurrent applies across all of them.
var liveShells shellAdmissions

// Displaces the oldest rather than refusing: refusing locks the credential holder out when a
// shell is left open on a machine they walked away from.
type shellAdmissions struct {
	mu   sync.Mutex
	live []*shellAdmission
}

type shellAdmission struct {
	// Assigned after the process spawns, so read under the list's lock.
	evict func()

	// Only the owner may displace an owner's shell: a handed-out link must not end the operator's session.
	protected bool
}

// The caller evicts outside the lock: ending a shell waits on a process. The displaced shell
// frees its slot now, not at exit, or a third arrival would evict the newcomer.
func (a *shellAdmissions) admit(max int, protected bool) (adm *shellAdmission, displaced *shellAdmission) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if max > 0 && len(a.live) >= max {
		i := a.oldestDisplaceable(protected)
		if i < 0 {
			return nil, nil
		}
		displaced = a.live[i]
		a.live = append(a.live[:i], a.live[i+1:]...)
	}
	adm = &shellAdmission{protected: protected}
	a.live = append(a.live, adm)
	return adm, displaced
}

func (a *shellAdmissions) oldestDisplaceable(protected bool) int {
	for i, live := range a.live {
		if protected || !live.protected {
			return i
		}
	}
	return -1
}

// Safe to call for one already displaced.
func (a *shellAdmissions) release(adm *shellAdmission) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i, live := range a.live {
		if live == adm {
			a.live = append(a.live[:i], a.live[i+1:]...)
			return
		}
	}
}

func (a *shellAdmissions) count() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.live)
}

func (a *shellAdmissions) setEvict(adm *shellAdmission, evict func()) {
	a.mu.Lock()
	adm.evict = evict
	a.mu.Unlock()
}

func (a *shellAdmissions) evictFunc(adm *shellAdmission) func() {
	a.mu.Lock()
	defer a.mu.Unlock()
	return adm.evict
}

const (
	maxShellBuffered        uint64 = bytestream.MaxBufferedAmount
	shellOutputDrainTimeout        = 5 * time.Second
	shellOutputCloseGrace          = time.Second
)

// Separate from the process: a pump can be stuck on data-channel backpressure after the process
// and its PTY have exited.
type shellOutput struct {
	sync.WaitGroup
	stop     chan struct{}
	stopOnce sync.Once
}

func newShellOutput() *shellOutput {
	return &shellOutput{stop: make(chan struct{})}
}

func (o *shellOutput) cancel() {
	if o != nil {
		o.stopOnce.Do(func() { close(o.stop) })
	}
}

func (o *shellOutput) cancelled() <-chan struct{} {
	if o == nil {
		return nil
	}
	return o.stop
}

func (o *shellOutput) wait(timeout time.Duration) bool {
	if o == nil {
		return true
	}
	done := make(chan struct{})
	go func() {
		o.Wait()
		close(done)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func finishOutput(output *shellOutput, timeout time.Duration) bool {
	if output.wait(timeout) {
		return true
	}
	output.cancel()
	_ = output.wait(shellOutputCloseGrace)
	return false
}

var ansiEscape = regexp.MustCompile(
	"\x1b\\[[0-?]*[ -/]*[@-~]" +
		"|\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)" +
		"|\x1b[@-Z\\\\-_]")

var otherControl = regexp.MustCompile("[\x00-\x08\x0b-\x1f\x7f]")

// A prompt without \n or \r waits for its line; the connector still sees everything live.
type lineMirror struct {
	w          io.Writer
	mu         sync.Mutex
	buf        bytes.Buffer
	color      bool
	lastRedraw string
}

func newLineMirror(w io.Writer) *lineMirror {
	color := false
	if f, ok := w.(*os.File); ok {
		color = term.IsTerminal(int(f.Fd()))
	}
	return &lineMirror{w: w, color: color}
}

func (m *lineMirror) Write(p []byte) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, b := range p {
		switch b {
		case '\n':
			m.flushLine(false)
		case '\r':
			m.flushLine(true)
		default:
			m.buf.WriteByte(b)
		}
	}
	return len(p), nil
}

func (m *lineMirror) flushLine(isRedraw bool) {
	if m.buf.Len() == 0 {
		return
	}
	cleaned := ansiEscape.ReplaceAll(m.buf.Bytes(), nil)
	cleaned = otherControl.ReplaceAll(cleaned, nil)
	m.buf.Reset()
	if len(cleaned) == 0 {
		// Noise leaves the dedup state alone, so a real redraw afterwards still emits.
		return
	}
	if isRedraw {
		if string(cleaned) == m.lastRedraw {
			return
		}
		m.lastRedraw = string(cleaned)
	} else {
		m.lastRedraw = ""
	}
	if m.color {
		_, _ = io.WriteString(m.w, ansiDim+mirrorPrefix)
		_, _ = m.w.Write(cleaned)
		_, _ = io.WriteString(m.w, ansiReset+"\n")
	} else {
		_, _ = io.WriteString(m.w, mirrorPrefix)
		_, _ = m.w.Write(cleaned)
		_, _ = m.w.Write([]byte{'\n'})
	}
}

const (
	shellTagStdin  byte = 0x00
	shellTagStdout byte = 0x01
	shellTagStderr byte = 0x02
	shellTagSignal byte = 0x03
	shellTagResize byte = 0x04 // [cols:u16][rows:u16] LE
)

type ShellHandler struct {
	// A connector that supplies a command is refused, and its env and cwd are ignored. Deliberately
	// no default command: one the far end may replace is a shell with extra steps.
	ForcedArgv []string

	ForcedEnv []string

	OwnerCredential bool

	// Resize stays enabled: it is per peer. Shared tmux viewers attach with -r, which since 3.2 implies
	// ignore-size (share.CheckVersion enforces the floor).
	ViewOnly bool

	// Raw, so a ^C, ^Z, ^\ or ^D arriving before the command sets raw mode itself is input, not a
	// signal that ends the attachment. ConPTY has no line discipline.
	RawPTY bool

	AcquireSlot func() (release func(), errMsg string)

	MaxConcurrent int

	StdoutMirror io.Writer
	StderrMirror io.Writer

	Verbose bool

	mu                 sync.Mutex
	streams            map[uint32]*shellSession
	closed             bool
	outputDrainTimeout time.Duration
}

type shellSession struct {
	ioMu    sync.Mutex
	cmd     *exec.Cmd
	ptyCmd  *ptylib.Cmd
	process *os.Process
	ptyFile ptylib.Pty
	stdin   io.WriteCloser
	// Closing them also unblocks a pump waiting on a descriptor a grandchild kept open.
	pipes  []*os.File
	output *shellOutput
	done   chan struct{}

	terminal  io.Reader
	drainOnce sync.Once
}

// On macOS a session leader's exit waits for its terminal output to drain, so once nothing reads
// the master wait4 never returns, and SIGKILL does not help. It stops at its first read after the
// reap, so finishPTY's close of the master takes effect.
func (s *shellSession) drainTerminal() {
	if s.terminal == nil {
		return
	}
	s.drainOnce.Do(func() {
		go func() {
			buf := make([]byte, 32<<10)
			for {
				if _, err := s.terminal.Read(buf); err != nil {
					return
				}
				select {
				case <-s.done:
					return
				default:
				}
			}
		}()
	})
}

func (s *shellSession) wait() error {
	if s.ptyCmd != nil {
		return s.ptyCmd.Wait()
	}
	return s.cmd.Wait()
}

func (s *shellSession) writeInput(body []byte) {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	if s.ptyFile != nil {
		_, _ = s.ptyFile.Write(body)
	} else if s.stdin != nil {
		_, _ = s.stdin.Write(body)
	}
}

func (s *shellSession) resize(cols, rows int) {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	if s.ptyFile != nil {
		_ = s.ptyFile.Resize(cols, rows)
	}
}

func (s *shellSession) closeInput() {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	if s.stdin != nil {
		_ = s.stdin.Close()
		s.stdin = nil
	}
}

func (s *shellSession) takePTY() ptylib.Pty {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	terminal := s.ptyFile
	s.ptyFile = nil
	return terminal
}

func NewShell(argv []string, verbose bool) *ShellHandler {
	return &ShellHandler{
		ForcedArgv:         argv,
		Verbose:            verbose,
		streams:            make(map[uint32]*shellSession),
		outputDrainTimeout: shellOutputDrainTimeout,
	}
}

func (h *ShellHandler) Type() string             { return "shell" }
func (h *ShellHandler) OnConnect(_ string) error { return nil }

func (h *ShellHandler) Close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	sessions := make([]*shellSession, 0, len(h.streams))
	for _, sess := range h.streams {
		sessions = append(sessions, sess)
	}
	h.mu.Unlock()
	for _, sess := range sessions {
		sess.drainTerminal() // the child can finish exiting
		if sess.process != nil {
			_ = terminateShellProcess(sess.process)
		}
	}
	if len(sessions) == 0 {
		return
	}

	grace := time.NewTimer(2 * time.Second)
	defer grace.Stop()
	for i, sess := range sessions {
		select {
		case <-sess.done:
		case <-grace.C:
			// A process may ignore SIGHUP; it must not keep a slot after its connection is gone.
			for _, remaining := range sessions[i:] {
				if remaining.process != nil {
					_ = remaining.process.Kill()
				}
			}
			killWait := time.NewTimer(time.Second)
			defer killWait.Stop()
			for _, remaining := range sessions[i:] {
				select {
				case <-remaining.done:
				case <-killWait.C:
					return
				}
			}
			return
		}
	}
}

type shellOpen struct {
	Type string            `json:"type"`
	Argv []string          `json:"argv,omitempty"`
	PTY  bool              `json:"pty"`
	Cols int               `json:"cols,omitempty"`
	Rows int               `json:"rows,omitempty"`
	Env  map[string]string `json:"env,omitempty"`
	Cwd  string            `json:"cwd,omitempty"`
}

func (h *ShellHandler) OnSYN(s Stream, payload []byte, final bool) error {
	var open shellOpen
	if err := json.Unmarshal(payload, &open); err != nil {
		h.sendShellError(s, "bad shell request: "+err.Error())
		return nil
	}

	// release owns the slot until waitAndFinish takes it over.
	var release func()
	var admission *shellAdmission
	if h.AcquireSlot != nil {
		rel, errMsg := h.AcquireSlot()
		if rel == nil {
			log.Printf("Shell rejected: %s", errMsg)
			h.sendShellError(s, errMsg)
			return nil
		}
		release = rel
	} else if h.MaxConcurrent > 0 {
		adm, displaced := liveShells.admit(h.MaxConcurrent, h.OwnerCredential)
		if adm == nil {
			// Refusing is the point: a handed-out link must not end the operator's session.
			log.Printf("Shell refused: max-sessions=%d, all held by the device owner", h.MaxConcurrent)
			h.sendShellError(s, "the device owner is using the shell; try again later")
			return nil
		}
		if displaced != nil {
			log.Printf("Shell displaced an older session: at max-sessions=%d", h.MaxConcurrent)
			if evict := liveShells.evictFunc(displaced); evict != nil {
				go evict()
			}
		}
		admission = adm
		release = func() { liveShells.release(adm) }
	}
	deferredRelease := release
	defer func() {
		if deferredRelease != nil {
			deferredRelease()
		}
	}()

	restricted := len(h.ForcedArgv) > 0

	// Refused rather than warned: a script reading stdout would believe the wrong output.
	if restricted && len(open.Argv) > 0 {
		log.Printf("Shell refused a command: this listener is pinned to %v", h.ForcedArgv)
		h.sendShellError(s, fmt.Sprintf(
			"this listener runs a fixed command and does not accept one (it runs: %s)",
			strings.Join(h.ForcedArgv, " ")))
		return nil
	}

	argv := h.ForcedArgv
	if len(argv) == 0 {
		argv = open.Argv
	}
	if len(argv) == 0 {
		argv = defaultShellArgv()
	}

	cmd := exec.Command(argv[0], argv[1:]...)
	if restricted {
		// Or a connector could steer the pinned command via PATH, loader variables or its working directory.
		if h.ForcedEnv != nil {
			cmd.Env = h.ForcedEnv
		} else {
			cmd.Env = os.Environ()
		}
	} else {
		cmd.Env = os.Environ()
		for k, v := range open.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		if open.Cwd != "" {
			cmd.Dir = open.Cwd
		}
	}

	// A PTY only on explicit request: non-interactive is the safer default.
	cols, rows := open.Cols, open.Rows
	if cols == 0 {
		cols = 80
	}
	if rows == 0 {
		rows = 24
	}

	sess := &shellSession{output: newShellOutput(), done: make(chan struct{})}
	var stdout, stderr io.Reader

	// Start and register under Close's lock: if Close wins no command runs, else the process is
	// registered before Close takes its snapshot.
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		h.sendShellError(s, "connection is closed")
		return nil
	}
	if h.streams[s.ID()] != nil {
		h.mu.Unlock()
		h.sendShellError(s, "a shell is already open on this stream")
		return nil
	}

	ptyMode := open.PTY && platformSupportsPTY
	if ptyMode {
		terminal, err := ptylib.New()
		if err != nil {
			h.mu.Unlock()
			h.sendShellError(s, "pty failed: "+err.Error())
			return nil
		}
		if err := terminal.Resize(cols, rows); err != nil {
			_ = terminal.Close()
			h.mu.Unlock()
			h.sendShellError(s, "pty resize failed: "+err.Error())
			return nil
		}
		if h.RawPTY {
			if err := makeRaw(terminal); err != nil {
				_ = terminal.Close()
				h.mu.Unlock()
				h.sendShellError(s, "pty raw mode failed: "+err.Error())
				return nil
			}
		}
		ptyCmd := terminal.Command(argv[0], argv[1:]...)
		ptyCmd.Env = cmd.Env
		ptyCmd.Dir = cmd.Dir
		if err := ptyCmd.Start(); err != nil {
			_ = terminal.Close()
			h.mu.Unlock()
			h.sendShellError(s, "spawn failed: "+err.Error())
			return nil
		}
		sess.ptyCmd = ptyCmd
		sess.process = ptyCmd.Process
		sess.ptyFile = terminal
		sess.terminal = terminal
		stdout = terminal
	} else {
		sin, err := cmd.StdinPipe()
		if err != nil {
			h.mu.Unlock()
			h.sendShellError(s, "stdin pipe: "+err.Error())
			return nil
		}
		// os.Pipe, not StdoutPipe: Wait closes StdoutPipe's ends while the pumps read them, so a command
		// that exits quickly would lose its output.
		outR, outW, err := os.Pipe()
		if err != nil {
			_ = sin.Close()
			h.mu.Unlock()
			h.sendShellError(s, "stdout pipe: "+err.Error())
			return nil
		}
		errR, errW, err := os.Pipe()
		if err != nil {
			_ = sin.Close()
			_ = outR.Close()
			_ = outW.Close()
			h.mu.Unlock()
			h.sendShellError(s, "stderr pipe: "+err.Error())
			return nil
		}
		cmd.Stdout = outW
		cmd.Stderr = errW
		if err := cmd.Start(); err != nil {
			_ = sin.Close()
			_ = outR.Close()
			_ = outW.Close()
			_ = errR.Close()
			_ = errW.Close()
			h.mu.Unlock()
			h.sendShellError(s, "spawn failed: "+err.Error())
			return nil
		}
		// Dropping our write ends lets the reader see EOF when the child goes.
		_ = outW.Close()
		_ = errW.Close()
		sess.cmd = cmd
		sess.process = cmd.Process
		sess.stdin = sin
		sess.pipes = []*os.File{outR, errR}
		stdout = outR
		stderr = errR
	}

	h.streams[s.ID()] = sess
	h.mu.Unlock()

	// Tell the connector before killing the process.
	if admission != nil {
		liveShells.setEvict(admission, func() {
			h.sendShellError(s, "another connection took the shell")
			if sess.process != nil {
				_ = terminateShellProcess(sess.process)
			}
		})
	}

	log.Printf("Shell started: argv=%v pty=%v", argv, ptyMode)

	deferredRelease = nil
	sess.output.Add(1)
	go func() {
		defer sess.output.Done()
		h.pumpReader(s, stdout, shellTagStdout, sess.output.cancelled())
	}()
	if stderr != nil {
		sess.output.Add(1)
		go func() {
			defer sess.output.Done()
			h.pumpReader(s, stderr, shellTagStderr, sess.output.cancelled())
		}()
	}
	go h.waitAndFinish(s, sess, argv, release)

	if final && !h.ViewOnly {
		h.closeStdin(s.ID())
	}

	return nil
}

func (h *ShellHandler) pumpReader(s Stream, r io.Reader, tag byte, cancelled <-chan struct{}) {
	buf := make([]byte, protocol.MaxChunkSize-1)
	backpressureTick := time.NewTicker(time.Millisecond)
	defer backpressureTick.Stop()
	var mirror io.Writer
	switch tag {
	case shellTagStdout:
		if h.StdoutMirror != nil {
			mirror = newLineMirror(h.StdoutMirror)
		}
	case shellTagStderr:
		if h.StderrMirror != nil {
			mirror = newLineMirror(h.StderrMirror)
		}
	}
	for {
		n, err := r.Read(buf)
		if n > 0 {
			if mirror != nil {
				_, _ = mirror.Write(buf[:n])
			}
			for s.BufferedAmount() > maxShellBuffered {
				select {
				case <-cancelled:
					return
				case <-backpressureTick.C:
				}
			}
			select {
			case <-cancelled:
				return
			default:
			}
			frame := make([]byte, 1+n)
			frame[0] = tag
			copy(frame[1:], buf[:n])
			if writeErr := s.WriteDAT(frame); writeErr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func makeRaw(p ptylib.Pty) error {
	u, ok := p.(ptylib.UnixPty)
	if !ok {
		return nil
	}
	_, err := term.MakeRaw(int(u.Slave().Fd()))
	return err
}

func (h *ShellHandler) OnDAT(s Stream, payload []byte) error {
	if len(payload) < 1 {
		return nil
	}
	tag := payload[0]
	body := payload[1:]

	h.mu.Lock()
	sess := h.streams[s.ID()]
	h.mu.Unlock()
	if sess == nil {
		return nil
	}

	switch tag {
	case shellTagStdin:
		if h.ViewOnly {
			return nil
		}
		sess.writeInput(body)
	case shellTagSignal:
		if h.ViewOnly {
			return nil
		}
		if sig := signalFromName(string(body)); sig != nil && sess.process != nil {
			_ = sess.process.Signal(sig)
		}
	case shellTagResize:
		if len(body) < 4 {
			return nil
		}
		cols := binary.LittleEndian.Uint16(body[0:2])
		rows := binary.LittleEndian.Uint16(body[2:4])
		sess.resize(int(cols), int(rows))
	}
	return nil
}

func (h *ShellHandler) OnFIN(s Stream, _ []byte) error {
	if h.ViewOnly {
		return nil
	}
	h.closeStdin(s.ID())
	return nil
}

func (h *ShellHandler) OnReset(s Stream, _, _ string) {
	h.mu.Lock()
	sess := h.streams[s.ID()]
	h.mu.Unlock()
	if sess == nil {
		return
	}
	sess.output.cancel()
	sess.drainTerminal() // nothing else reads the master now
	if sess.process != nil {
		_ = terminateShellProcess(sess.process)
	}
	sess.closeInput()
}

func (h *ShellHandler) closeStdin(streamID uint32) {
	h.mu.Lock()
	sess := h.streams[streamID]
	h.mu.Unlock()
	if sess == nil {
		return
	}
	sess.closeInput()
	// Not closed here, which would stop output too; the PTY closes in waitAndFinish.
}

// New DAT dispatch stops first, so the returned PTY closes without racing input or resize.
func (h *ShellHandler) detachSession(streamID uint32, running *shellSession) ptylib.Pty {
	h.mu.Lock()
	delete(h.streams, streamID)
	h.mu.Unlock()
	return running.takePTY()
}

func (h *ShellHandler) waitAndFinish(s Stream, running *shellSession, argv []string, release func()) {
	err := running.wait()
	terminal := h.detachSession(s.ID(), running)
	if release != nil {
		release()
	}
	close(running.done)

	var drained bool
	if terminal != nil {
		drained = finishPTY(terminal, running.output, h.outputDrainTimeout)
	} else {
		drained = finishOutput(running.output, h.outputDrainTimeout)
	}
	if !drained {
		log.Printf("Shell output drain timed out: argv=%v", argv)
	}
	for _, f := range running.pipes {
		_ = f.Close()
	}

	exitCode := 0
	var signalName string
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
				if ws.Signaled() {
					signalName = ws.Signal().String()
				}
				exitCode = ws.ExitStatus()
			} else {
				exitCode = -1
			}
		} else {
			exitCode = -1
		}
	}

	if signalName != "" {
		log.Printf("Shell exited: argv=%v code=%d signal=%s", argv, exitCode, signalName)
	} else {
		log.Printf("Shell exited: argv=%v code=%d", argv, exitCode)
	}

	finPayload := map[string]interface{}{"exit_code": exitCode}
	if signalName != "" {
		finPayload["signal"] = signalName
	}
	data, _ := json.Marshal(finPayload)
	_ = s.WriteFIN(data)
}

func (h *ShellHandler) sendShellError(s Stream, msg string) {
	hdr, _ := json.Marshal(map[string]string{"error": msg})
	_ = s.WriteSYN(hdr)
	_ = s.WriteFIN(nil)
}
