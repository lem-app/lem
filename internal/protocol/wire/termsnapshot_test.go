// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The frame (internal/control/web/test/snapshot.test.mjs) checks the same file.
func TestSnapshotVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", "terminal-snapshot.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []struct {
			ID, Hex, Text string
			OK            bool
			Op            byte
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 8 {
		t.Fatal("too few vectors")
	}
	for _, c := range f.Cases {
		p, _ := hex.DecodeString(c.Hex)
		s, err := DecodeSnapshot(p)
		if (err == nil) != c.OK {
			t.Errorf("%s: ok %v, got %v", c.ID, c.OK, err)
			continue
		}
		if !c.OK {
			continue
		}
		if s.Op != c.Op || string(s.Text) != c.Text {
			t.Errorf("%s: op %d text %q, want op %d text %q", c.ID, s.Op, s.Text, c.Op, c.Text)
		}
		if !bytes.Equal(EncodeSnapshot(s), p) {
			t.Errorf("%s: no round trip", c.ID)
		}
	}
}

// The frame (internal/control/web/test/snapshot.test.mjs) checks the same file.
func TestNoticeVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", "terminal-notice.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []struct {
			ID, Hex string
			OK      bool
			Items   []NoticeItem
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 16 {
		t.Fatal("too few vectors")
	}
	for _, c := range f.Cases {
		p, _ := hex.DecodeString(c.Hex)
		items, err := DecodeNotice(p)
		if (err == nil) != c.OK {
			t.Errorf("%s: ok %v, got %v", c.ID, c.OK, err)
			continue
		}
		if !c.OK {
			continue
		}
		if !reflect.DeepEqual(items, c.Items) {
			t.Errorf("%s: %+v, want %+v", c.ID, items, c.Items)
		}
		if back, err := EncodeNotice(items); err != nil || !bytes.Equal(back, p) {
			t.Errorf("%s: no round trip: %v", c.ID, err)
		}
	}
}

func TestEncodeNoticeRefusesWhatTheFrameWould(t *testing.T) {
	for name, items := range map[string][]NoticeItem{
		"none":             nil,
		"too many":         make([]NoticeItem, MaxNoticeItems+1),
		"unknown kind":     {{Kind: 12}},
		"name on a lost":   {{Kind: NoticeLost, Name: "a"}},
		"count on a held":  {{Kind: NoticeHeld, Count: 2}},
		"no name":          {{Kind: NoticeLeft}},
		"control in name":  {{Kind: NoticeLeft, Name: "a\x1b[31mb"}},
		"not utf-8":        {{Kind: NoticeLeft, Name: "a\xffb"}},
		"long name":        {{Kind: NoticeLeft, Name: string(make([]byte, MaxNoticeName+1))}},
		"count on a name":  {{Kind: NoticeLeft, Name: "a", Count: 1}},
		"no count":         {{Kind: NoticeMoreLeft}},
		"name on a count":  {{Kind: NoticeMoreViewing, Name: "a", Count: 1}},
		"name on a notice": {{Kind: NoticeCopyPaused, Name: "a"}},
	} {
		if b, err := EncodeNotice(items); err == nil {
			t.Errorf("%s: encoded as %x", name, b)
		}
	}
}

// The frame (internal/control/web/test/rows.test.mjs) checks the same file.
func TestFramesCopyVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", "terminal-frames-copy.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []struct {
			ID, Hex, Text string
			OK, Last      bool
			TooLong       bool `json:"too_long"`
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 12 {
		t.Fatal("too few vectors")
	}
	for _, c := range f.Cases {
		p, _ := hex.DecodeString(c.Hex)
		last, tooLong, text, err := DecodeFramesCopy(p)
		if (err == nil) != c.OK {
			t.Errorf("%s: ok %v, decoder %v", c.ID, c.OK, err)
			continue
		}
		if c.OK && (last != c.Last || tooLong != c.TooLong || string(text) != c.Text) {
			t.Errorf("%s: last %v too long %v text %q", c.ID, last, tooLong, text)
		}
	}
}
