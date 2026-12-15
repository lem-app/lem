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
	"syscall"
)

// Main is `lem pty-holder [SOCKET]`: the holder of the user it runs as, until it is told to
// stop. Its shells end with it.
func Main(args []string, stderr io.Writer, newScreen NewScreen) int {
	if len(args) > 1 {
		fmt.Fprintln(stderr, "usage: lem pty-holder [SOCKET]")
		return 2
	}
	// A holder outlives whatever terminal or session it was started from.
	signal.Ignore(syscall.SIGHUP)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logger := log.New(stderr, "", log.LstdFlags)
	acct, err := lookupAccount(ctx)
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
	if err := Serve(ctx, Config{Socket: sock, User: acct, NewScreen: newScreen, Logf: logger.Printf}); err != nil {
		logger.Printf("lem pty-holder: %v", err)
		return 1
	}
	return 0
}
