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

package store

import (
	"encoding/hex"
	"testing"
)

// shippedChecksums is the checksum, sha256(name + "\x00" + sql), of every
// migration that has shipped, as deployed databases hold it in
// schema_migrations. Taken from the code at 6ba116e, the history production
// ran. A new migration is added here once it ships; an entry is never edited.
var shippedChecksums = map[int]string{
	1:  "3102034511630e43018994d8b13ed082d2b69ac6094c3d7c724026320a26676e",
	2:  "b6d496e223634b44f3330fb8384ab15e936e4878b965900f04bada015396c095",
	3:  "615df7baa3f68404e7ef0c7b4357b4407a10a75b1b075f73885a73b2c5beaa1d",
	4:  "b839a0d500c41e35c5750e90ef4d06d43db14e6d92b070fa6723ad582c829647",
	5:  "de06d0834eb8dc6a4b55b76502478b903a02c0c68842413cb4a83841c97f4e1b",
	6:  "638229a47607d31a3fe2fe01526020e30dedb1b22b59ca23ca179bf01b96a3d9",
	7:  "4ea32f66b98135fff96862d82e70483ff0ddbd5f2aa409cdd473e9ddfa1ceaed",
	8:  "0ab3d1c34d6cc2467728514cbc5ccceb01f1f78102fc7fc6ba7b9af2e774bb30",
	9:  "4f5f5f2cfe22b8bc521641d634cb1250f01d76ffdfcdaad640a12ac43d5960b4",
	10: "ac270d803d0ab3f1d6e668c6ba8cd91fdc0d9a82424655b0e0469b6a14d1b360",
	11: "bf7d16ebb393dd2c8b35bd2bc8103dc40c7871ecba84d575c03222d91059e182",
	12: "625fbc8e54fb8ed74a0dff49a26fd2d7bf74f7355c4aae0d6e72c2c24b9ca6cf", // v0.1.4: pinned from the PR that adds it
	13: "53258596c19f0ba508791697ddb3dda9954a03567f86d7dd24ce1e8f73328ac7", // ADR-0011 §20 step 1: pinned from the PR that adds it
	14: "0e6404cffe215e06410750a4d77292e92b954a47905cc1df04e691c91cbf7519", // ADR-0010 phase 1, shares: pinned from the PR that adds it
	15: "5cf2c97c623ba9aa27fecaeff03cee9f62c2501c1d3cd8ffb573debd13f8bfec", // ADR-0010 §18, shares.invite_sid and owner_notice_at: pinned from the PR that adds it
	16: "304bb956ebb71e8c9dd256cb0e1e2aa3041cca502bc9b3b2fafa50a8abd194fc", // ADR-0013 §10.3, shares rebuilt for apps and held: pinned from the PR that adds it
	17: "8088f9d0982198e5b76f42bfde2b48dc161d0f4ef184811dd2751362ff5a0e7a", // ADR-0014 §5.1, tab sessions and their keys: pinned from the PR that adds it
	18: "9b31ef892fc6f842227fcbf369e3faf55997df84ea8640f1776bef8f46c7ae9d", // ADR-0015 §8.4, an own and a shared relay pool per user: pinned from the PR that adds it
}

// Every shipped migration still hashes to the checksum deployed databases
// recorded. An edit to a shipped step, even to a word in an SQL comment,
// makes Open refuse every existing database (ErrSchemaHistory): the control
// plane crash-loops on deploy. PR #167's rename did exactly that to step 10.
func TestMigrationChecksumsPinned(t *testing.T) {
	byVersion := make(map[int]migration, len(migrations))
	for _, m := range migrations {
		byVersion[m.version] = m
	}
	for v, want := range shippedChecksums {
		m, ok := byVersion[v]
		if !ok {
			t.Errorf("shipped migration %d is missing: applied migrations are never removed", v)
			continue
		}
		if got := hex.EncodeToString(checksum(m)); got != want {
			t.Errorf("migration %d (%q) checksum = %s, want %s: applied migrations are immutable "+
				"byte for byte, comments and whitespace included, and so is the name; deployed "+
				"databases would refuse this binary (ErrSchemaHistory). Restore the shipped bytes "+
				"and make the change a NEW migration.", v, m.name, got, want)
		}
	}
}
