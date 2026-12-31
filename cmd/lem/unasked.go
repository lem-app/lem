// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"io"
)

// withoutUnasked leaves out what net/http logs, for want of a way to tell it not to, of a server that goes on
// after its answer: the line quotes the server, which may be a service of another machine.
type withoutUnasked struct{ io.Writer }

func (w withoutUnasked) Write(p []byte) (int, error) {
	if bytes.Contains(p, []byte("Unsolicited response received on idle HTTP channel")) {
		return len(p), nil
	}
	return w.Writer.Write(p)
}
