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

// Binary DAT payloads on a terminal stream, which the control plane never sees. Answer text is tmux's
// capture-pane -e -J output, SGR only, each answer starting from the default attributes.
const (
	TagHistory        byte = 6
	HistoryOpen       byte = 1
	HistoryPage       byte = 2
	HistoryClose      byte = 3
	HistoryRequestLen      = 12
	HistoryAnswerHead      = 17
	MaxHistoryPage         = 1000
	// MaxHistoryAnswer bounds an answer's DAT payload: an SWSP chunk.
	MaxHistoryAnswer = 32768
)

const (
	HistoryAlt         byte = 1
	HistoryUnavailable byte = 2
	HistoryGone        byte = 4
	HistoryCut         byte = 8
	historyFlags            = HistoryAlt | HistoryUnavailable | HistoryGone | HistoryCut
)

type HistoryRequest struct {
	Op    byte
	Snap  uint32
	From  uint32
	Lines uint16
}

type HistoryAnswer struct {
	Op    byte
	Snap  uint32
	Total uint32
	From  uint32
	Count uint16
	Flags byte
	Text  []byte
}

var ErrHistory = errors.New("wire: not a history request or answer")

func EncodeHistoryRequest(r HistoryRequest) []byte {
	b := make([]byte, HistoryRequestLen)
	b[0] = TagHistory
	b[1] = r.Op
	binary.LittleEndian.PutUint32(b[2:6], r.Snap)
	binary.LittleEndian.PutUint32(b[6:10], r.From)
	binary.LittleEndian.PutUint16(b[10:12], r.Lines)
	return b
}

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

// What the frame accepts: term.js historyAnswer must agree, by the vectors.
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
