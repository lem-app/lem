// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package connector has the programs of the engine's user reach the services of the owner's other
// machines (Serve): through a helper that asks for one by its names (Connect), or a socket for each. A port
// that the owner turned on has every other user's reach one too.
package connector

import (
	"encoding/json"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// Code says why a program does not reach a service, or no longer does. It is the engine's own word:
// nothing that the other machine or the control plane wrote is in it.
type Code string

const (
	// There is no such service among those this machine has access to.
	Unknown Code = "unknown"
	// More than one machine has a service of that name.
	Several Code = "several"
	Ended   Code = "ended"
	// This machine has no session at the control plane.
	Offline Code = "offline"
	// The other machine has none.
	Off     Code = "off"
	Held    Code = "held"
	Limited Code = "limited"
	Changed Code = "changed"
	NoPath  Code = "no_path"
	// The other machine lets this one not in, or not to that service.
	Refused Code = "refused"
	Busy    Code = "busy"
	// Nothing takes connections at the service's port, or another user's program does.
	Silent  Code = "silent"
	Foreign Code = "foreign"
	Failed  Code = "failed"
)

// A Row is one service that this machine has been given access to.
type Row struct {
	Service string `json:"service"`
	Machine string `json:"machine"`
	State   State  `json:"state"`
	// The path of its socket would be longer than one may be.
	NoSocket bool `json:"no_socket,omitempty"`
	// Its port at 127.0.0.1, if the owner turned one on, and how many requests were refused there.
	Port    int   `json:"port,omitempty"`
	Refused int64 `json:"refused,omitempty"`
}

type State string

const (
	StateIdle      State = "idle"
	StateConnected State = "connected"
	StateChanged   State = "changed"
	StateEnded     State = "ended"
	// Another program has its port, or another service's record names it too.
	StatePortInUse State = "port_in_use"
	// Its port cannot be opened for another reason.
	StateNoPort State = "no_port"
)

type request struct {
	List    bool   `json:"list,omitempty"`
	Service string `json:"service,omitempty"`
	Machine string `json:"machine,omitempty"`
}

// The service's bytes follow a reply that is OK in HTTP's chunked coding, which tells an end from a
// break. After them come two replies more: how those bytes ended, and where that was well, how the helper's
// own did once they have.
type reply struct {
	OK       bool     `json:"ok,omitempty"`
	Error    Code     `json:"error,omitempty"`
	Machines []string `json:"machines,omitempty"`
	Services []Row    `json:"services,omitempty"`
}

func parse(line []byte) (q request, ok bool) {
	m, err := protocol.ParseStrictObject(line)
	if err != nil {
		return q, false
	}
	for name, v := range m {
		var to any
		switch name {
		case "list":
			to = &q.List
		case "service":
			to = &q.Service
		case "machine":
			to = &q.Machine
		default:
			return q, false
		}
		if json.Unmarshal(v, to) != nil {
			return q, false
		}
	}
	if q.List {
		return q, len(m) == 1
	}
	_, named := m["machine"]
	return q, resource.ValidTypedName(q.Service) && (!named || resource.ValidTypedName(q.Machine))
}

// Of says it of a service in words for its user. An empty machine is one that was not named.
func (c Code) Of(service, machine string) string {
	what, there := service, "the other machine"
	if machine != "" {
		what, there = service+" on "+machine, machine
	}
	switch c {
	case Unknown:
		return "this machine has no access to " + what
	case Ended:
		return "access to " + what + " has ended"
	case Offline:
		return "this machine is not connected to Lem now"
	case Off:
		return there + " is not connected to Lem now"
	case Held:
		return "this machine connected from an older copy: confirm in the dashboard that it was you"
	case Limited:
		return "too many attempts, try again in a few minutes"
	case Changed:
		return there + " is not the machine it was when access was given, so nothing was sent to it"
	case NoPath:
		return there + " could not be reached"
	case Refused:
		return there + " did not let this machine in"
	case Busy:
		return there + " is too busy"
	case Silent:
		return what + " is not running"
	case Foreign:
		return "another user's program answers as " + what
	}
	return "the connection to " + what + " failed"
}
