//go:build windows

package streamtype

import (
	"os"
	"time"

	ptylib "github.com/aymanbagabas/go-pty"
	"golang.org/x/sys/windows"
)

func defaultShellArgv() []string {
	if shell := os.Getenv("COMSPEC"); shell != "" {
		return []string{shell}
	}
	return []string{"cmd.exe"}
}

const platformSupportsPTY = true

func terminateShellProcess(process *os.Process) error { return process.Kill() }

func finishPTY(terminal ptylib.Pty, output *shellOutput, timeout time.Duration) bool {
	conpty, ok := terminal.(ptylib.ConPty)
	if !ok {
		if output.wait(timeout) {
			_ = terminal.Close()
			return true
		}
		output.cancel()
		_ = terminal.Close()
		_ = output.wait(shellOutputCloseGrace)
		return false
	}
	// ClosePseudoConsole can wait for its output to drain before Windows 11 24H2. Keep the read
	// pipe open until EOF: go-pty's Close closes it at once and can drop the final bytes.
	closed := make(chan struct{})
	go func() {
		windows.ClosePseudoConsole(windows.Handle(conpty.Fd()))
		close(closed)
	}()
	drained := output.wait(timeout)
	if !drained {
		output.cancel()
	}
	_ = conpty.InputPipe().Close()
	_ = conpty.OutputPipe().Close()
	if !drained {
		_ = output.wait(shellOutputCloseGrace)
	}
	select {
	case <-closed:
	case <-time.After(shellOutputCloseGrace):
		drained = false
	}
	return drained
}

func signalFromName(name string) os.Signal {
	switch name {
	case "INT", "SIGINT", "TERM", "SIGTERM", "KILL", "SIGKILL":
		// os.Process.Signal only implements Kill on Windows, so INT and TERM end the whole shell session.
		return os.Kill
	}
	return nil
}
