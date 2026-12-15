// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"encoding/binary"
	"errors"
	"unicode/utf8"
)

// Never frame to engine, and only on a stream whose SYN reply said "snapshot":true. A notice
// is a list of kinds from this table, each with a name or a count: the words shown are the
// frame's own, so nothing an engine or a guest's name holds is shown as anything but a name.
const (
	TagNotice byte = 9

	NoticeJoinedTyping  byte = 1 // name: joined, and can type
	NoticeJoinedViewing byte = 2 // name: joined, viewing
	NoticeNowViewing    byte = 3 // name: could type, now only views
	NoticeLeft          byte = 4 // name: left
	NoticeLeftTyped     byte = 5 // name: left, and could type while here
	NoticeCopyPaused    byte = 6 // program copy is paused while a guest can type
	NoticeMoreLeft      byte = 7 // count: others who left, not named
	NoticeMoreViewing   byte = 8 // count: others viewing, not named
	// The three below say something of the terminal itself, in the frame's fixed words.
	NoticeHeld    byte = 9  // the screen is as it stood before a long string the program has not ended; nothing follows until it has
	NoticeLost    byte = 10 // the terminal is lost: the stream ends after this
	NoticeSizeOff byte = 11 // this frame's size is not the terminal's: refused, or another typist's is in force

	NoticeHead     = 2
	MaxNoticeItems = 8
	// MaxNoticeName is in bytes; the frame shows at most 40 characters of a name.
	MaxNoticeName = 160
)

type NoticeItem struct {
	Kind  byte   `json:"kind"`
	Name  string `json:"name,omitempty"`
	Count uint16 `json:"count,omitempty"`
}

var ErrNotice = errors.New("wire: not a terminal notice")

func noticeNamed(kind byte) bool { return kind >= NoticeJoinedTyping && kind <= NoticeLeftTyped }

func noticeCounted(kind byte) bool { return kind == NoticeMoreLeft || kind == NoticeMoreViewing }

func noticeFixed(kind byte) bool {
	return kind == NoticeCopyPaused || kind == NoticeHeld || kind == NoticeLost || kind == NoticeSizeOff
}

// A name is valid UTF-8 without C0 controls or DEL; the frame cleans it further before showing it.
func noticeName(b []byte) bool {
	if len(b) == 0 || len(b) > MaxNoticeName || !utf8.Valid(b) {
		return false
	}
	for _, c := range b {
		if c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

func EncodeNotice(items []NoticeItem) ([]byte, error) {
	if len(items) == 0 || len(items) > MaxNoticeItems {
		return nil, ErrNotice
	}
	b := []byte{TagNotice, byte(len(items))}
	for _, it := range items {
		switch {
		case noticeNamed(it.Kind) && noticeName([]byte(it.Name)) && it.Count == 0:
			b = append(b, it.Kind, byte(len(it.Name)))
			b = append(b, it.Name...)
		case noticeCounted(it.Kind) && it.Count > 0 && it.Name == "":
			b = binary.LittleEndian.AppendUint16(append(b, it.Kind, 2), it.Count)
		case noticeFixed(it.Kind) && it.Count == 0 && it.Name == "":
			b = append(b, it.Kind, 0)
		default:
			return nil, ErrNotice
		}
	}
	return b, nil
}

// What the frame accepts: term.js noticeMessage must agree, by the vectors. A notice with one
// bad item is no notice.
func DecodeNotice(p []byte) ([]NoticeItem, error) {
	if len(p) < NoticeHead || p[0] != TagNotice || p[1] == 0 || p[1] > MaxNoticeItems {
		return nil, ErrNotice
	}
	items := make([]NoticeItem, 0, p[1])
	rest := p[NoticeHead:]
	for range int(p[1]) {
		if len(rest) < 2 || len(rest) < 2+int(rest[1]) {
			return nil, ErrNotice
		}
		kind, arg := rest[0], rest[2:2+int(rest[1])]
		rest = rest[2+len(arg):]
		switch {
		case noticeNamed(kind) && noticeName(arg):
			items = append(items, NoticeItem{Kind: kind, Name: string(arg)})
		case noticeCounted(kind) && len(arg) == 2 && binary.LittleEndian.Uint16(arg) > 0:
			items = append(items, NoticeItem{Kind: kind, Count: binary.LittleEndian.Uint16(arg)})
		case noticeFixed(kind) && len(arg) == 0:
			items = append(items, NoticeItem{Kind: kind})
		default:
			return nil, ErrNotice
		}
	}
	if len(rest) != 0 {
		return nil, ErrNotice
	}
	return items, nil
}
