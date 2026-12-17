// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"strconv"
	"time"

	"github.com/lem-app/lem/internal/protocol"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// A terminal stream of frames: the SYN asks with "frames":{"v":[1],"from":{"epoch":E,"seq":N}},
// the versions the browser reads and the frame it holds (E 16 hexadecimal digits; "from" may be
// left out), which the first frame may build on; the reply says "frames":{"v":1} when the
// engine sends them, of that version. Off unless both ask.

type terminalFrames interface {
	CarriesFrames() bool
	FramesVersion() int
	AckFrame(seq uint64, draw time.Duration, whole bool)
}

// terminalViewFrames is a view's stream of frames, whose frames the engine acks.
type terminalViewFrames interface {
	CarriesFrames() bool
	ViewFrameWritten()
}

// The most a view's stream may have written and not yet sent before its next frame is acked:
// a view on a slow link is sent no more than this and the holder's least bound beyond what
// its link took.
const viewFramesBuffered = 64 << 10

// viewFrameWritten acks a view's frame once its last piece is written and what the stream
// has not yet sent is under viewFramesBuffered. It holds the stream's writer meanwhile, which
// is the stream's own pace.
func viewFrameWritten(s interface{ BufferedAmount() uint64 }, ts TerminalStream, p []byte) {
	v, ok := ts.(terminalViewFrames)
	if !ok || !v.CarriesFrames() || len(p) < wire.FramesHead || p[0] != wire.TagFrames || p[1] != 1 {
		return
	}
	for s.BufferedAmount() > viewFramesBuffered {
		select {
		case <-ts.Done():
			return
		case <-time.After(5 * time.Millisecond):
		}
	}
	v.ViewFrameWritten()
}

// framesAsked reads the SYN's "frames": absent is no; anything but the object above is bad.
func framesAsked(m map[string]json.RawMessage) (versions []int, epoch, from uint64, ok, bad bool) {
	raw, there := m["frames"]
	if !there {
		return nil, 0, 0, false, false
	}
	obj, err := protocol.ParseStrictObject(raw)
	if err != nil {
		return nil, 0, 0, false, true
	}
	vraw, okv := obj["v"]
	if !okv || len(obj) > 2 {
		return nil, 0, 0, false, true
	}
	if json.Unmarshal(vraw, &versions) != nil || len(versions) == 0 || len(versions) > 8 {
		return nil, 0, 0, false, true
	}
	for _, v := range versions {
		if v < 1 || v > 255 {
			return nil, 0, 0, false, true
		}
	}
	if fraw, ok := obj["from"]; ok {
		f, err := protocol.ParseStrictObject(fraw)
		if err != nil || len(f) != 2 {
			return nil, 0, 0, false, true
		}
		var e string
		if json.Unmarshal(f["epoch"], &e) != nil || len(e) != 16 || json.Unmarshal(f["seq"], &from) != nil || from > 1<<35 || string(f["seq"]) == "null" {
			return nil, 0, 0, false, true
		}
		if epoch, err = strconv.ParseUint(e, 16, 64); err != nil {
			return nil, 0, 0, false, true
		}
	} else if len(obj) != 1 {
		return nil, 0, 0, false, true
	}
	return versions, epoch, from, true, false
}

// ackFrame passes a frame's ack on, on a stream of frames.
func ackFrame(ts TerminalStream, p []byte) {
	f, ok := ts.(terminalFrames)
	if !ok || !f.CarriesFrames() {
		return
	}
	seq, draw, flags, err := wire.DecodeFramesAck(p)
	if err != nil {
		return
	}
	f.AckFrame(seq, time.Duration(draw)*time.Millisecond, flags&wire.FramesAckWhole != 0)
}

type framesReply struct {
	V int `json:"v"`
}

type terminalFramesAsk interface {
	CarriesFrames() bool
	FramesAsk(body []byte)
}

// askFrames passes an ask of history or find on, on a stream of frames; false on any other
// stream, whose tag 6 is the tmux history's.
func askFrames(ts TerminalStream, p []byte) bool {
	f, ok := ts.(terminalFramesAsk)
	if !ok || !f.CarriesFrames() {
		return false
	}
	f.FramesAsk(p[1:])
	return true
}
