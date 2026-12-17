// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestFramesAsked(t *testing.T) {
	for _, c := range []struct {
		syn      string
		versions []int
		epoch    uint64
		from     uint64
		ok, bad  bool
	}{
		{`{}`, nil, 0, 0, false, false},
		{`{"frames":{"v":[1]}}`, []int{1}, 0, 0, true, false},
		{`{"frames":{"v":[2,1]}}`, []int{2, 1}, 0, 0, true, false},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed000000010001","seq":41}}}`, []int{1}, 0x5eed000000010001, 41, true, false},
		{`{"frames":true}`, nil, 0, 0, false, true},
		{`{"frames":null}`, nil, 0, 0, false, true},
		{`{"frames":{}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[]}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[0]}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"x":1}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed","seq":1}}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed00000001000g","seq":1}}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed000000010001","seq":-1}}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed000000010001","seq":null}}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed000000010001"}}}`, nil, 0, 0, false, true},
		{`{"frames":{"v":[1],"from":{"epoch":"5eed000000010001","seq":99999999999999}}}`, nil, 0, 0, false, true},
	} {
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(c.syn), &m); err != nil {
			t.Fatal(err)
		}
		versions, epoch, from, ok, bad := framesAsked(m)
		if !slices.Equal(versions, c.versions) && c.ok || epoch != c.epoch || from != c.from || ok != c.ok || bad != c.bad {
			t.Errorf("%s: %v %x %d %v %v", c.syn, versions, epoch, from, ok, bad)
		}
	}
	seq, draw, flags, err := wire.DecodeFramesAck(wire.EncodeFramesAck(1<<33+5, 17, wire.FramesAckWhole))
	if err != nil || seq != 1<<33+5 || draw != 17 || flags != wire.FramesAckWhole {
		t.Errorf("an ack read back as %d %d %d %v", seq, draw, flags, err)
	}
	if _, _, _, err := wire.DecodeFramesAck(make([]byte, 11)); err == nil {
		t.Error("an ack of 11 bytes taken")
	}
	bad := wire.EncodeFramesAck(1, 1, 0)
	bad[11] = 2
	if _, _, _, err := wire.DecodeFramesAck(bad); err == nil {
		t.Error("an ack with an unknown flag taken")
	}
}
