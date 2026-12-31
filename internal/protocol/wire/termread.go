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

// The "agent" stream's bounds (catalogue.go): the longest line, what is kept of a message's
// text, of a result's and of a tool's input or change, what is kept of a session, and what may
// wait for a page.
const (
	MaxAgentLine    = 1 << 20
	MaxAgentText    = 128 << 10
	MaxAgentResult  = 64 << 10
	MaxAgentInput   = 64 << 10
	MaxAgentSession = 8 << 20
	MaxAgentItems   = 4000
	MaxAgentBehind  = 4 << 20
	// How deeply an approval's call may nest and still be shown whole, and so be allowed.
	MaxAgentDepth = 32
	// One action of a page's, and how many may wait for their outcome.
	MaxAgentAction = 256 << 10
	MaxAgentWaits  = 32
	// What a session says it has: its slash commands, and the models and permission modes it
	// takes, each a name and a line about it.
	MaxAgentCommands = 1000
	MaxAgentChoices  = 64
	MaxAgentAbout    = 1024
	MaxAgentName     = 256
	// The files one message may name, and the longest path of one.
	MaxAgentFiles = 16
	MaxAgentPath  = 4096
	// What may follow a slash command's name: as much as a line typed after it.
	MaxAgentArgs = 16 << 10
)

// The "sessions" stream's bounds (catalogue.go): the rows of one list, the bytes of a row's title,
// as a terminal's title has, and of its folder, the terminals a row names, and the bytes of the whole
// line.
const (
	MaxSessions         = 64
	MaxSessionTitle     = 120
	MaxSessionFolder    = 512
	MaxSessionTerminals = 8
	MaxSessionsLine     = 64 << 10
)
