// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"bytes"
	"encoding/json"

	"github.com/lem-app/lem/internal/protocol"
)

// Only terminal.create carries a cwd; the other three carry the label alone.
func sealedArgsType(kind string) (string, bool) {
	switch kind {
	case "terminal.create":
		return "labels_terminal_args", true
	case "app.create", "terminal.rename", "app.rename":
		return "labels_name_args", true
	}
	return "", false
}

func SealOperationArgs(key []byte, kind, targetID, opKey string, a SealedArgs) (string, error) {
	typ, ok := sealedArgsType(kind)
	if !ok {
		return "", errAt(kind, "carries no sealed arguments")
	}
	if typ == "labels_name_args" && a.Cwd != "" {
		return "", errAt(kind, "carries no cwd")
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(a); err != nil {
		return "", err
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if err := ValidateType(typ, b); err != nil {
		return "", err
	}
	return protocol.SealArgs(key, kind, targetID, opKey, b)
}

// What opens is checked as strictly as a document the control plane carried in plain.
func OpenOperationArgs(key []byte, kind, targetID, opKey, sealed string) (SealedArgs, error) {
	typ, ok := sealedArgsType(kind)
	if !ok {
		return SealedArgs{}, errAt(kind, "carries no sealed arguments")
	}
	b, err := protocol.OpenArgs(key, kind, targetID, opKey, sealed)
	if err != nil {
		return SealedArgs{}, err
	}
	if err := ValidateType(typ, b); err != nil {
		return SealedArgs{}, err
	}
	var a SealedArgs
	if err := json.Unmarshal(b, &a); err != nil {
		return SealedArgs{}, errAt(typ, "%v", err)
	}
	return a, nil
}
