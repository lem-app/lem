// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package sealed

import (
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What the library can make for the most machines is stored, and not a byte more, whatever the
// contract lets by.
func TestWrapsLimitIsTheLibrarys(t *testing.T) {
	set := func(n int, last string) []byte {
		b := binary.BigEndian.AppendUint16(append([]byte{0, 0, 0, 1}, make([]byte, 16)...), uint16(n))
		for i := range n {
			id := fmt.Sprintf("m_%026d", i)
			if i == n-1 {
				id += last
			}
			b = append(binary.BigEndian.AppendUint16(append(b, forMachine), uint16(len(id))), id...)
			b = append(b, 0, 0, 0, 1, 0, 0, 0, 1)
			b = append(b, make([]byte, 60)...)
		}
		return b
	}
	most := set(protocol.MaxWraps, "")
	if _, wraps, ok := parseWraps(most); !ok || len(wraps) != protocol.MaxWraps || len(most) != protocol.MaxWrapsLen {
		t.Errorf("%d wraps of %d bytes: %v", len(wraps), len(most), ok)
	}
	if _, _, ok := parseWraps(set(protocol.MaxWraps, "x")); ok {
		t.Error("took a set a byte over the limit")
	}
	if _, _, ok := parseWraps(set(protocol.MaxWraps+1, "")); ok {
		t.Error("took one wrap too many")
	}
}

// The contract has its own copies of the limits: they are these.
func TestLimitsAreTheContracts(t *testing.T) {
	ch, _ := wire.Contract().Channel(wire.ChanHTTP)
	put, ok := ch.Message("sealed.put.request")
	if !ok || put.MaxBytes != MaxBody {
		t.Fatalf("the contract's body is %d bytes, not %d", put.MaxBytes, MaxBody)
	}
	field := func(fields []wire.Field, name string) *wire.Spec {
		for _, f := range fields {
			if f.Name == name {
				return wire.Contract().Resolve(f.Spec)
			}
		}
		t.Fatalf("no field %s", name)
		return nil
	}
	for name, most := range map[string]int{"names": MaxNames, "workspace": MaxWorkspace, "wraps": protocol.MaxWrapsLen} {
		sp := field(put.Fields, name)
		if name != "wraps" {
			sp = field(sp.Fields, "sealed")
		}
		if want := base64.RawURLEncoding.EncodedLen(most); sp.MaxLen != want {
			t.Errorf("%s: the contract takes %d characters, %d bytes are %d", name, sp.MaxLen, most, want)
		}
	}
}
