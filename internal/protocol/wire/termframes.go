// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"encoding/binary"
	"errors"
)

// Frames of the screen (the row stream), on a terminal stream whose SYN asked
// "frames":true and whose reply said so: the engine sends tag TagFrames in place of
// snapshots and output, and a typing frame sends TagFramesAck for each frame it drew.
const (
	TagFrames    byte = 10
	TagFramesAck byte = 11
	// engine→frame on a stream of frames: a program's copy (OSC 52), its text in pieces as a
	// frame's (last u8, then bytes), only to the owner's frame that typed a moment ago; and
	// the bell, no payload, at most one in 200 ms and none that would wait.
	TagFramesCopy byte = 12
	TagFramesBell byte = 13
	// A piece's head: the tag and a flag, 1 on a frame's last piece.
	FramesHead = 2
	// FramesAckLen is an ack's exact length: tag, seq u64, draw u16 (milliseconds), flags u8
	// (FramesAckWhole: the frame's rows are not the screen's, and it asks for a whole frame).
	FramesAckLen   = 12
	FramesAckWhole = 1
	// FramesCopyTooLong is a copy's flag, beside last: the program's copy was too long to take
	// and nothing was copied. The piece carries no text and is the copy's only one.
	FramesCopyTooLong = 2
	// FramesAskMax bounds an ask of history or find (TagHistory on a stream of frames), its
	// tag included.
	FramesAskMax = 1 + 16 + 5 + 256
)

var ErrFrames = errors.New("wire: not a terminal frames message")

// EncodeFramesPiece is one piece of a frame, at most MaxSnapshotChunk bytes with its head.
func EncodeFramesPiece(last bool, b []byte) []byte {
	p := make([]byte, FramesHead, FramesHead+len(b))
	p[0] = TagFrames
	if last {
		p[1] = 1
	}
	return append(p, b...)
}

// EncodeFramesAck is a frame's ack: the frame drawn, and how often the frame draws.
func EncodeFramesAck(seq uint64, drawMs uint16, flags byte) []byte {
	p := make([]byte, FramesAckLen)
	p[0] = TagFramesAck
	binary.LittleEndian.PutUint64(p[1:], seq)
	binary.LittleEndian.PutUint16(p[9:], drawMs)
	p[11] = flags
	return p
}

// DecodeFramesAck reads an ack, exactly FramesAckLen bytes.
func DecodeFramesAck(p []byte) (seq uint64, drawMs uint16, flags byte, err error) {
	if len(p) != FramesAckLen || p[0] != TagFramesAck || p[11]&^FramesAckWhole != 0 {
		return 0, 0, 0, ErrFrames
	}
	return binary.LittleEndian.Uint64(p[1:]), binary.LittleEndian.Uint16(p[9:]), p[11], nil
}

// EncodeFramesCopy is one piece of a program's copy.
func EncodeFramesCopy(last bool, b []byte) []byte {
	p := EncodeFramesPiece(last, b)
	p[0] = TagFramesCopy
	return p
}

// EncodeFramesCopyTooLong says a program's copy was too long to take: nothing was copied.
func EncodeFramesCopyTooLong() []byte {
	return []byte{TagFramesCopy, 1 | FramesCopyTooLong}
}

// DecodeFramesCopy reads one piece of a copy: whether it is the last, whether the copy was
// too long to take, and the piece's text.
func DecodeFramesCopy(p []byte) (last, tooLong bool, text []byte, err error) {
	if len(p) < FramesHead || len(p) > MaxSnapshotChunk || p[0] != TagFramesCopy || p[1]&^(1|FramesCopyTooLong) != 0 {
		return false, false, nil, ErrFrames
	}
	last, tooLong, text = p[1]&1 != 0, p[1]&FramesCopyTooLong != 0, p[2:]
	if tooLong && (!last || len(text) > 0) || !tooLong && len(text) == 0 {
		return false, false, nil, ErrFrames
	}
	return last, tooLong, text, nil
}
