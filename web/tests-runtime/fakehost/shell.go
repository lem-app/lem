// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// The shell of terminals opened from now on, as a spec says it (tests/lib/shell.ts): whether its
// line editor takes a paste as one, as bash, zsh and fish do at their prompt, and what a command
// prints. What is typed at the editor shows in every tab. A command it names ends the editor, as
// in a shell; its words bring a prompt back or not.

import (
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

const lineEditor = "\x1b[?2004h$ "

var (
	shellMu   sync.Mutex
	shellMode = struct {
		Prompt bool
		Says   map[string]string
	}{}
)

func shellPrompt() string {
	shellMu.Lock()
	defer shellMu.Unlock()
	if shellMode.Prompt {
		return lineEditor
	}
	return "$ "
}

func shellSays(cmd string) (string, bool) {
	shellMu.Lock()
	defer shellMu.Unlock()
	out, ok := shellMode.Says[cmd]
	return "\x1b[?2004l" + out, ok
}

// POST /shell with {"prompt":true,"says":{"<command>":"<what it prints>"}}; {} is as before.
func shellAPI(w http.ResponseWriter, r *http.Request) {
	shellMu.Lock()
	defer shellMu.Unlock()
	shellMode.Prompt, shellMode.Says = false, nil
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&shellMode); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
