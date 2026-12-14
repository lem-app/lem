//go:build unix

package streamtype

import (
	"testing"
	"time"

	ptylib "github.com/aymanbagabas/go-pty"
)

// This process holds the pty's slave open, so a read on the master never
// returns EOF or EIO unless finishPTY closes the slave itself.
func TestFinishPTYDrainsWithoutWaitingOutTheTimeout(t *testing.T) {
	terminal, err := ptylib.New()
	if err != nil {
		t.Skipf("no pty available: %v", err)
	}

	cmd := terminal.Command("/bin/sh", "-c", "printf 'tail-bytes'; exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}

	output := newShellOutput()
	read := make(chan []byte, 1)
	output.Add(1)
	go func() {
		defer output.Done()
		var got []byte
		buf := make([]byte, 512)
		for {
			n, err := terminal.Read(buf)
			got = append(got, buf[:n]...)
			if err != nil {
				read <- got
				return
			}
		}
	}()

	_ = cmd.Wait()

	// Long enough that a pass means EOF, not the deadline; short enough that
	// a regression fails instead of slowing the test.
	const timeout = 3 * time.Second
	start := time.Now()
	drained := finishPTY(terminal, output, timeout)
	elapsed := time.Since(start)

	if !drained {
		t.Errorf("finishPTY timed out after %v instead of reaching EOF", elapsed)
	}
	if elapsed > timeout/2 {
		t.Errorf("finishPTY took %v, close to the %v timeout -- it is waiting the clock out", elapsed, timeout)
	}

	select {
	case got := <-read:
		if string(got) != "tail-bytes" {
			t.Errorf("read %q, want the bytes written before exit", got)
		}
	case <-time.After(time.Second):
		t.Error("the pump never finished")
	}
}
