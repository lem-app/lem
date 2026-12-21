// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import "crypto/ed25519"

// A machine's word, under its own key, that it holds the roster up to head: the head's hash covers
// every entry before it, so an acknowledgement of a head at or after a removal, whose hash is the
// one the browser's own chain has at that sequence, says the machine took that removal. The control
// plane relays and stores acknowledgements and can forge none; one of an older head says nothing
// of a later removal, and a machine's head only moves forward. The root, and how often lem approve
// replaced the machine's roster, are signed too: a head under another root, or from before a
// replace, says nothing of the roster the machine holds now.
//
//	M_ack = DomainRosterAck ‖ 0x00 ‖ str16 machine_id ‖ u32 mkv ‖ u32 pn ‖ root[32] ‖ u32 seq ‖ hash[32]
const DomainRosterAck = "lem-roster-ack-v1"

func RosterAckMessage(machineID string, keyVersion, replaced uint32, head RosterHead) ([]byte, error) {
	if keyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b := appendDomain(make([]byte, 0, 128), DomainRosterAck)
	b, err := appendStr16(b, "machine_id", machineID)
	if err != nil {
		return nil, err
	}
	b = appendU32(b, keyVersion)
	b = appendU32(b, replaced)
	b = append(b, head.Root[:]...)
	b = appendU32(b, head.Seq)
	return append(b, head.Hash[:]...), nil
}

func VerifyRosterAck(pub ed25519.PublicKey, machineID string, keyVersion, replaced uint32, head RosterHead, sig []byte) bool {
	m, err := RosterAckMessage(machineID, keyVersion, replaced, head)
	return err == nil && len(pub) == ed25519.PublicKeySize && ed25519.Verify(pub, m, sig)
}
