// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// A terminal stream of frames: the SYN asks with "frames":true, or with the number of the
// frame the browser holds, which the first frame may build on; the reply says "frames":true
// when the engine sends them. Off unless both ask.

type terminalFrames interface {
	CarriesFrames() bool
	AckFrame(seq uint64, draw time.Duration)
}

// framesAsked reads the SYN's "frames": absent is no, true or 0 is yes from nothing, a
// number is the frame held. Anything else is bad.
func framesAsked(m map[string]json.RawMessage) (from uint64, ok, bad bool) {
	raw, there := m["frames"]
	if !there {
		return 0, false, false
	}
	switch string(raw) {
	case "true":
		return 0, true, false
	case "false":
		return 0, false, false
	case "null":
		// Which json.Unmarshal would let pass as 0.
		return 0, false, true
	}
	var n uint64
	if json.Unmarshal(raw, &n) != nil || n > 1<<35 {
		return 0, false, true
	}
	return n, true, false
}

// ackFrame passes a frame's ack on, on a stream of frames.
func ackFrame(ts TerminalStream, p []byte) {
	f, ok := ts.(terminalFrames)
	if !ok || !f.CarriesFrames() {
		return
	}
	seq, draw, err := wire.DecodeFramesAck(p)
	if err != nil {
		return
	}
	f.AckFrame(seq, time.Duration(draw)*time.Millisecond)
}
