// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package sealed

import (
	"encoding/binary"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
)

// The set of wraps, as much as is in the clear: u32 generation ‖ key id[16] ‖ u16 count ‖ the wraps by
// machine id, one each: u8 1 ‖ u16 length ‖ machine id ‖ u32 key version ‖ u32 epoch ‖ the sealed key[60].
// It is taken apart so that a removed machine's wrap can go, and put together again byte for byte.
const (
	wrapsHead  = 4 + 16 + 2
	wrapHead   = 1 + 2
	wrapTail   = 4 + 4 + 60
	maxMachine = 64
	forMachine = 1
)

func parseWraps(b []byte) (store.SealedKey, []store.SealedWrap, bool) {
	var k store.SealedKey
	fail := func() (store.SealedKey, []store.SealedWrap, bool) { return store.SealedKey{}, nil, false }
	if len(b) < wrapsHead || len(b) > protocol.MaxWrapsLen {
		return fail()
	}
	k.Generation = binary.BigEndian.Uint32(b)
	copy(k.ID[:], b[4:])
	n := int(binary.BigEndian.Uint16(b[20:]))
	if k.Generation == 0 || n > protocol.MaxWraps {
		return fail()
	}
	b = b[wrapsHead:]
	wraps := make([]store.SealedWrap, 0, n)
	last := ""
	for range n {
		if len(b) < wrapHead || b[0] != forMachine {
			return fail()
		}
		idLen := int(binary.BigEndian.Uint16(b[1:]))
		size := wrapHead + idLen + wrapTail
		if idLen > maxMachine || len(b) < size {
			return fail()
		}
		id, ref := string(b[wrapHead:wrapHead+idLen]), b[wrapHead+idLen:]
		if id <= last || binary.BigEndian.Uint32(ref) == 0 || binary.BigEndian.Uint32(ref[4:]) == 0 {
			return fail()
		}
		wraps = append(wraps, store.SealedWrap{MachineID: id, Wrap: b[:size:size]})
		b, last = b[size:], id
	}
	return k, wraps, len(b) == 0
}

func encodeWraps(k store.SealedKey, wraps []store.SealedWrap) []byte {
	b := append(binary.BigEndian.AppendUint32(nil, k.Generation), k.ID[:]...)
	b = binary.BigEndian.AppendUint16(b, uint16(len(wraps)))
	for _, w := range wraps {
		b = append(b, w.Wrap...)
	}
	return b
}
