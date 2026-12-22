// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Writes protocol/lock-corpus-v1.json, lock-names-v1.json and lock-messages-v1.json from fixed test keys. Everything in them is built here from the
// standard library alone, never with internal/protocol/lock, so an encoder and its corpus cannot
// be wrong together. Regenerate deliberately, never to make a red test green.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
)

var files = map[string]func() any{
	"lock-corpus-v1.json":   func() any { return build() },
	"lock-names-v1.json":    func() any { return buildNames() },
	"lock-messages-v1.json": func() any { return buildMessages() },
}

func main() {
	out := flag.String("out", "protocol", "directory to write the corpus into")
	flag.Parse()
	for file, of := range files {
		b, err := generate(of())
		if err != nil {
			log.Fatal(err)
		}
		name := filepath.Join(*out, file)
		if err := os.WriteFile(name, b, 0o644); err != nil {
			log.Fatal(err)
		}
		fmt.Println("wrote", name)
	}
}

func generate(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
