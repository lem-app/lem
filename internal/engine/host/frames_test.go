// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"testing"

	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestFramesAsked(t *testing.T) {
	for _, c := range []struct {
		syn     string
		from    uint64
		ok, bad bool
	}{
		{`{}`, 0, false, false},
		{`{"frames":true}`, 0, true, false},
		{`{"frames":false}`, 0, false, false},
		{`{"frames":41}`, 41, true, false},
		{`{"frames":-1}`, 0, false, true},
		{`{"frames":"1"}`, 0, false, true},
		{`{"frames":null}`, 0, false, true},
		{`{"frames":1.5}`, 0, false, true},
		{`{"frames":99999999999999}`, 0, false, true},
	} {
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(c.syn), &m); err != nil {
			t.Fatal(err)
		}
		from, ok, bad := framesAsked(m)
		if from != c.from || ok != c.ok || bad != c.bad {
			t.Errorf("%s: %d %v %v", c.syn, from, ok, bad)
		}
	}
	seq, draw, err := wire.DecodeFramesAck(wire.EncodeFramesAck(1<<33+5, 17))
	if err != nil || seq != 1<<33+5 || draw != 17 {
		t.Errorf("an ack read back as %d %d %v", seq, draw, err)
	}
	if _, _, err := wire.DecodeFramesAck(make([]byte, 10)); err == nil {
		t.Error("an ack of 10 bytes taken")
	}
}
