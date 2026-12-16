// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"os/user"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"

	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

// Main is `lem pty-holder [SOCKET]`: the holder of the user it runs as, until it is told to
// stop. Its shells end with it.
func Main(args []string, stderr io.Writer, newScreen NewScreen) int {
	return mainWith(args, stderr, newScreen, func(ctx context.Context) (hostuser.Account, string, error) {
		acct, err := lookupAccount(ctx)
		if err != nil {
			return acct, "", err
		}
		// The name is for USER and LOGNAME only; without one they stay as the holder has them.
		name := ""
		if u, err := user.LookupId(strconv.FormatUint(uint64(acct.UID), 10)); err == nil {
			name = u.Username
		}
		return acct, name, nil
	}, nil)
}

func mainWith(args []string, stderr io.Writer, newScreen NewScreen,
	lookup func(context.Context) (hostuser.Account, string, error), adjust func(*Config)) int {
	if len(args) > 1 {
		fmt.Fprintln(stderr, "usage: lem pty-holder [SOCKET]")
		return 2
	}
	// A holder outlives whatever terminal or session it was started from, so a hangup is
	// taken and dropped. It is never set to be ignored: an ignored signal stays ignored in
	// every program the holder starts, and no shell could then end its jobs by hanging up.
	// A signal the holder takes is back at its default in what it starts.
	hup := make(chan os.Signal, 1)
	signal.Notify(hup, syscall.SIGHUP)
	go func() {
		for range hup {
		}
	}()
	defer func() {
		signal.Stop(hup)
		close(hup)
	}()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// What an error names, a directory of the user's among it, is written as every other
	// text Lem shows is: no control character of a path reaches whoever reads the log.
	logger := log.New(sanitized{stderr}, "", log.LstdFlags)
	acct, name, err := lookup(ctx)
	if err != nil {
		logger.Printf("lem pty-holder: %v", err)
		return 1
	}
	sock := DefaultSocket(acct.Home)
	if len(args) == 1 {
		sock = args[0]
	}
	if sock == "" {
		logger.Print("lem pty-holder: no runtime directory for the socket (XDG_RUNTIME_DIR)")
		return 1
	}
	cfg := Config{Socket: sock, User: acct, UserName: name, NewScreen: newScreen, Logf: logger.Printf}
	if adjust != nil {
		adjust(&cfg)
	}
	// Left to itself the collector lets what is dead grow as large as what
	// is live before it looks, and gives freed memory back to the system
	// late. A lower limit that whoever runs the holder has set stands.
	if limit := heapLimit(cfg.Limits); limit < debug.SetMemoryLimit(-1) {
		debug.SetMemoryLimit(limit)
	}
	if err := Serve(ctx, cfg); err != nil {
		logger.Printf("lem pty-holder: %v", err)
		return 1
	}
	return 0
}

type sanitized struct{ w io.Writer }

func (s sanitized) Write(p []byte) (int, error) {
	if _, err := io.WriteString(s.w, display.Line(strings.TrimSuffix(string(p), "\n"))+"\n"); err != nil {
		return 0, err
	}
	return len(p), nil
}

// What the holder keeps in the collector's memory beside its queues and the
// snapshots on their way: the runtime and the compiled emulator, a read's
// buffer, a tail and the waiting answers of each terminal, and the copy of a
// terminal that passes through while it is cut, resized or drawn.
const heapAllowance = 128 << 20

// heapLimit is where the collector is told to keep its memory: what the
// limits let wait for subscribers, the snapshots on their way at the most
// their bounds let them reach (twice each, see Limits.Snapshots), and the
// allowance. The screens are not
// in it. Their memory is the emulator's own, outside the collector's, and
// is bounded by the emulator's limits. The collector works harder as its
// memory nears this, and nothing is refused at it.
//
// Not in it either: what each screen keeps beside its instance, up to a
// megabyte a terminal, which the emulator counts against the machine's
// limit. A holder with hundreds of terminals that each hold that megabyte
// has the collector working harder than this limit means it to.
func heapLimit(l Limits) int64 {
	l = l.withDefaults()
	return l.MachineQueue + 2*l.Snapshots + 2*l.GuestSnapshots + heapAllowance
}
