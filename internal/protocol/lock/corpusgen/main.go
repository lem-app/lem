// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Writes protocol/lock-corpus-v1.json from fixed test keys. Everything in it is built here from the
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

const fileName = "lock-corpus-v1.json"

func main() {
	out := flag.String("out", "protocol", "directory to write the corpus into")
	flag.Parse()
	b, err := generate()
	if err != nil {
		log.Fatal(err)
	}
	name := filepath.Join(*out, fileName)
	if err := os.WriteFile(name, b, 0o644); err != nil {
		log.Fatal(err)
	}
	fmt.Println("wrote", name)
}

func generate() ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(build()); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
