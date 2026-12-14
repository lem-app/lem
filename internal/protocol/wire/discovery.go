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

package wire

import (
	"bytes"
	"encoding/json"
	"slices"

	"github.com/lem-app/lem/internal/protocol"
)

type AppDiscovery struct {
	V         int                  `json:"v"`
	Listeners []DiscoveredListener `json:"listeners"`
	Truncated bool                 `json:"truncated"`
}

type DiscoveredListener struct {
	Port    int     `json:"port"`
	Addr    string  `json:"addr"`
	Foreign bool    `json:"foreign"`
	UID     *uint32 `json:"uid,omitempty"`
	User    string  `json:"user,omitempty"`
	Process string  `json:"process,omitempty"`
	Title   string  `json:"title,omitempty"`
}

const MaxDiscovered = 200

// Sealed and in base64url it stays under the schema's 77824, and a signaling
// operation.result under its channel's 96 KiB.
const MaxDiscoveryBytes = 56 << 10

func ValidateType(name string, raw []byte) error {
	sp, ok := theSchema.types[name]
	if !ok {
		return errAt(name, "unknown type")
	}
	if _, err := protocol.ParseStrictObject(raw); err != nil {
		return errAt(name, "%v", err)
	}
	return theSchema.validate(sp, raw, name, MaxVersion)
}

func marshalDiscovery(d AppDiscovery) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(d); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func EncodeAppDiscovery(d AppDiscovery) ([]byte, error) {
	if d.Listeners == nil {
		d.Listeners = []DiscoveredListener{}
	}
	d.Listeners = slices.Clone(d.Listeners)
	b, err := marshalDiscovery(d)
	for i := len(d.Listeners) - 1; err == nil && len(b) > MaxDiscoveryBytes && i >= 0; i-- {
		if d.Listeners[i].Title != "" {
			d.Listeners[i].Title = ""
			b, err = marshalDiscovery(d)
		}
	}
	if err != nil {
		return nil, err
	}
	if len(b) > MaxDiscoveryBytes {
		return nil, errAt("app_discovery", "%d bytes over the %d cap", len(b), MaxDiscoveryBytes)
	}
	if err := ValidateType("app_discovery", b); err != nil {
		return nil, err
	}
	return b, nil
}

func DecodeAppDiscovery(raw []byte) (AppDiscovery, error) {
	if len(raw) > MaxDiscoveryBytes {
		return AppDiscovery{}, errAt("app_discovery", "%d bytes over the %d cap", len(raw), MaxDiscoveryBytes)
	}
	if err := ValidateType("app_discovery", raw); err != nil {
		return AppDiscovery{}, err
	}
	var d AppDiscovery
	if err := json.Unmarshal(raw, &d); err != nil {
		return AppDiscovery{}, errAt("app_discovery", "%v", err)
	}
	return d, nil
}
