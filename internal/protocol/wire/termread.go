// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

// The "read" stream's bounds (catalogue.go): the most a file may be to be shown, and the most
// the connection may hold not yet sent before the engine sends more of a file.
const (
	MaxViewSize  = 5 << 20
	ReadBuffered = 128 << 10
)

// The "list" stream's bounds (catalogue.go): the most names one listing gives, and the most
// bytes its document may be.
const (
	MaxListEntries = 2000
	MaxListBytes   = 512 << 10
)
