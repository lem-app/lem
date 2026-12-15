// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import "errors"

// Never frame to engine, and only on a stream whose SYN reply said "snapshot":true. A snapshot
// has its own tag so that nothing a program prints can start or end one.
const (
	TagSnapshot   byte = 8
	SnapshotBegin byte = 1
	SnapshotChunk byte = 2
	SnapshotEnd   byte = 3
	SnapshotHead       = 2
	// MaxSnapshotChunk bounds a chunk's DAT payload, head included: an SWSP chunk.
	MaxSnapshotChunk = 32768
)

type Snapshot struct {
	Op   byte
	Text []byte
}

var ErrSnapshot = errors.New("wire: not a terminal snapshot message")

func EncodeSnapshot(s Snapshot) []byte {
	b := make([]byte, SnapshotHead, SnapshotHead+len(s.Text))
	b[0] = TagSnapshot
	b[1] = s.Op
	return append(b, s.Text...)
}

// What the frame accepts: term.js snapshotMessage must agree, by the vectors.
func DecodeSnapshot(p []byte) (Snapshot, error) {
	if len(p) < SnapshotHead || len(p) > MaxSnapshotChunk || p[0] != TagSnapshot {
		return Snapshot{}, ErrSnapshot
	}
	s := Snapshot{Op: p[1], Text: p[SnapshotHead:]}
	switch {
	case (s.Op == SnapshotBegin || s.Op == SnapshotEnd) && len(s.Text) == 0,
		s.Op == SnapshotChunk && len(s.Text) > 0:
		return s, nil
	}
	return Snapshot{}, ErrSnapshot
}
