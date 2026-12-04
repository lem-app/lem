// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package wire

import (
	"bytes"
	"encoding/binary"
	"errors"
)

// Terminal stream DAT tag 6: the pane's history, a page at a time, for the
// frame's history view (ADR-0004 §4.1.3, implementation notes S). These
// are binary DAT payloads on a terminal stream, not JSON messages: the
// data plane, which the control plane never sees.
//
// A request (frame→engine) is exactly HistoryRequestLen bytes:
//
//	[6][op u8][snap u32 LE][from u32 LE][lines u16 LE]
//
//   - open (1): take a new snapshot of the pane's history and screen, and
//     answer its newest lines; snap and from are 0.
//   - page (2): lines of snapshot snap older than its newest from lines.
//   - close (3): drop snapshot snap; from and lines are 0. No answer.
//
// lines is 1 to MaxHistoryPage for open and page. An answer
// (engine→frame), in request order, one DAT each:
//
//	[6][op u8][snap u32 LE][total u32 LE][from u32 LE][count u16 LE][flags u8][text]
//
// text is count lines, oldest first, each ended by "\n": tmux's
// capture-pane -e -J output, SGR only, with each answer starting from the
// default attributes (the engine prefixes the state its first line
// inherits). count may be fewer than asked (the frame's size bound);
// from+count <= total; from+count == total is the start of the history.
const (
	TagHistory        byte = 6
	HistoryOpen       byte = 1
	HistoryPage       byte = 2
	HistoryClose      byte = 3
	HistoryRequestLen      = 12
	HistoryAnswerHead      = 17
	// MaxHistoryPage bounds one request's lines.
	MaxHistoryPage = 1000
	// MaxHistoryAnswer bounds an answer's DAT payload: an SWSP chunk.
	MaxHistoryAnswer = 32768
)

// Answer flags.
const (
	// HistoryAlt: the pane is in its alternate screen (a full-screen
	// program), which has no history: no snapshot; scroll it with tag 5.
	HistoryAlt byte = 1
	// HistoryUnavailable: no snapshot now (tmux failed, or the engine is
	// at its limit); the frame falls back to tag 5.
	HistoryUnavailable byte = 2
	// HistoryGone: no such snapshot (closed, expired or replaced); open
	// again.
	HistoryGone byte = 4
	// HistoryCut: the snapshot dropped its oldest lines to stay within the
	// engine's size bound, so its start is not the pane's.
	HistoryCut byte = 8
	historyFlags    = HistoryAlt | HistoryUnavailable | HistoryGone | HistoryCut
)

// HistoryRequest is a decoded tag 6 request.
type HistoryRequest struct {
	Op    byte
	Snap  uint32
	From  uint32
	Lines uint16
}

// HistoryAnswer is a decoded tag 6 answer.
type HistoryAnswer struct {
	Op    byte
	Snap  uint32
	Total uint32
	From  uint32
	Count uint16
	Flags byte
	Text  []byte
}

// ErrHistory is returned for a tag 6 payload outside the rules above.
var ErrHistory = errors.New("wire: not a history request or answer")

// EncodeHistoryRequest is r's payload, tag included.
func EncodeHistoryRequest(r HistoryRequest) []byte {
	b := make([]byte, HistoryRequestLen)
	b[0] = TagHistory
	b[1] = r.Op
	binary.LittleEndian.PutUint32(b[2:6], r.Snap)
	binary.LittleEndian.PutUint32(b[6:10], r.From)
	binary.LittleEndian.PutUint16(b[10:12], r.Lines)
	return b
}

// DecodeHistoryRequest parses and checks a request payload, tag included.
func DecodeHistoryRequest(p []byte) (HistoryRequest, error) {
	if len(p) != HistoryRequestLen || p[0] != TagHistory {
		return HistoryRequest{}, ErrHistory
	}
	r := HistoryRequest{
		Op:    p[1],
		Snap:  binary.LittleEndian.Uint32(p[2:6]),
		From:  binary.LittleEndian.Uint32(p[6:10]),
		Lines: binary.LittleEndian.Uint16(p[10:12]),
	}
	page := r.Lines >= 1 && r.Lines <= MaxHistoryPage
	switch {
	case r.Op == HistoryOpen && r.Snap == 0 && r.From == 0 && page,
		r.Op == HistoryPage && r.Snap != 0 && page,
		r.Op == HistoryClose && r.Snap != 0 && r.From == 0 && r.Lines == 0:
		return r, nil
	}
	return HistoryRequest{}, ErrHistory
}

// EncodeHistoryAnswer is a's payload, tag included. It does not check a.
func EncodeHistoryAnswer(a HistoryAnswer) []byte {
	b := make([]byte, HistoryAnswerHead, HistoryAnswerHead+len(a.Text))
	b[0] = TagHistory
	b[1] = a.Op
	binary.LittleEndian.PutUint32(b[2:6], a.Snap)
	binary.LittleEndian.PutUint32(b[6:10], a.Total)
	binary.LittleEndian.PutUint32(b[10:14], a.From)
	binary.LittleEndian.PutUint16(b[14:16], a.Count)
	b[16] = a.Flags
	return append(b, a.Text...)
}

// DecodeHistoryAnswer parses and checks an answer payload, tag included:
// what the frame accepts (term.js historyAnswer agrees, by the vectors).
func DecodeHistoryAnswer(p []byte) (HistoryAnswer, error) {
	if len(p) < HistoryAnswerHead || len(p) > MaxHistoryAnswer || p[0] != TagHistory {
		return HistoryAnswer{}, ErrHistory
	}
	a := HistoryAnswer{
		Op:    p[1],
		Snap:  binary.LittleEndian.Uint32(p[2:6]),
		Total: binary.LittleEndian.Uint32(p[6:10]),
		From:  binary.LittleEndian.Uint32(p[10:14]),
		Count: binary.LittleEndian.Uint16(p[14:16]),
		Flags: p[16],
		Text:  p[HistoryAnswerHead:],
	}
	none := a.Flags&(HistoryAlt|HistoryUnavailable|HistoryGone) != 0
	switch {
	case a.Op != HistoryOpen && a.Op != HistoryPage,
		a.Flags&^historyFlags != 0,
		none && (a.Count != 0 || len(a.Text) != 0 || a.Snap != 0 || a.Total != 0 || a.From != 0),
		!none && a.Snap == 0,
		uint64(a.From)+uint64(a.Count) > uint64(a.Total),
		bytes.Count(a.Text, []byte{'\n'}) != int(a.Count),
		len(a.Text) > 0 && a.Text[len(a.Text)-1] != '\n':
		return HistoryAnswer{}, ErrHistory
	}
	return a, nil
}
