// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package herdr

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// An agent in a herdr pane is in no Lem terminal's session: herdr's server made the pane's. It is
// shown in a Lem terminal whose client of that same server has the pane in focus. What ties the
// two is herdr's word and the kernel's, never the agent's: herdr says which process leads the
// pane's session, the kernel says the agent is in that session, and the kernel says which process
// listens on the socket both the agent's pane and the terminal's client lead to.

// sessionOf is the process that leads pid's session, by the kernel's word.
var sessionOf = unix.Getsid

// PaneOf is the herdr pane process pid runs in and its server, when herdr says the pane's shell
// leads pid's session. The pane is named by pid's environment, as herdr gives it to what runs in
// a pane; only herdr's answer, checked against the kernel, makes it so. None on any doubt.
func PaneOf(ctx context.Context, pid int) (Server, string, bool) {
	if pid <= 1 {
		return Server{}, "", false
	}
	ctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	type where struct{ sock, pane string }
	w, ok := inTime(ctx, func() (where, bool) {
		env, ok := procText(pid, "environ")
		if !ok {
			return where{}, false
		}
		vars := envMap(env)
		sock, pane := vars["HERDR_SOCKET_PATH"], vars["HERDR_PANE_ID"]
		return where{sock, pane}, vars["HERDR_ENV"] == "1" && filepath.IsAbs(sock) && validPane(pane)
	})
	if !ok {
		return Server{}, "", false
	}
	req, _ := json.Marshal(map[string]any{"id": "lem", "method": "pane.process_info", "params": map[string]string{"pane_id": w.pane}})
	line, srv, ok := call(ctx, w.sock, string(req)+"\n")
	if !ok {
		return Server{}, "", false
	}
	var a struct {
		ID     string `json:"id"`
		Result *struct {
			Type string `json:"type"`
			Info *struct {
				PaneID   string `json:"pane_id"`
				ShellPID *int   `json:"shell_pid"`
			} `json:"process_info"`
		} `json:"result"`
	}
	if json.Unmarshal(bytes.TrimSpace(line), &a) != nil || a.ID != "lem" || a.Result == nil ||
		a.Result.Type != "pane_process_info" || a.Result.Info == nil || a.Result.Info.ShellPID == nil {
		return Server{}, "", false
	}
	shell := *a.Result.Info.ShellPID
	if a.Result.Info.PaneID != w.pane || shell <= 1 {
		return Server{}, "", false
	}
	// The pane's shell leads its session, and herdr holds it unreaped: its number is no other's.
	if sid, err := sessionOf(pid); err != nil || sid != shell {
		return Server{}, "", false
	}
	return srv, w.pane, true
}

// Focus is the pane in focus in the server that the herdr client front is attached to, and that
// server.
func Focus(ctx context.Context, front int, home string) (Server, string, bool) {
	if front <= 1 {
		return Server{}, "", false
	}
	ctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	sock, ok := inTime(ctx, func() (string, bool) { return clientSocket(front, home) })
	if !ok {
		return Server{}, "", false
	}
	line, srv, ok := call(ctx, sock, request)
	if !ok {
		return Server{}, "", false
	}
	var a struct {
		ID     string `json:"id"`
		Result *struct {
			Type string `json:"type"`
			Pane *struct {
				PaneID  string `json:"pane_id"`
				Focused bool   `json:"focused"`
			} `json:"pane"`
		} `json:"result"`
	}
	if json.Unmarshal(bytes.TrimSpace(line), &a) != nil || a.ID != "lem" || a.Result == nil ||
		a.Result.Type != "pane_current" || a.Result.Pane == nil || !a.Result.Pane.Focused || !validPane(a.Result.Pane.PaneID) {
		return Server{}, "", false
	}
	return srv, a.Result.Pane.PaneID, true
}

// The events after which the focus may be on another pane.
const subscribe = `{"id":"lem","method":"events.subscribe","params":{"subscriptions":[` +
	`{"type":"pane.focused"},{"type":"tab.focused"},{"type":"workspace.focused"},` +
	`{"type":"pane.closed"},{"type":"pane.exited"},{"type":"pane.moved"}]}}` + "\n"

// Changes tells, on changed, when the focus may have moved in the server the herdr client front is
// attached to, until ctx ends or the server stops telling; then changed is closed. What an event
// says is not read: the focus is asked again (Focus). Each line is bounded, and one over the
// bound ends the watch.
func Changes(ctx context.Context, front int, home string) (srv Server, changed <-chan struct{}, ok bool) {
	if front <= 1 {
		return Server{}, nil, false
	}
	wctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	sock, ok := inTime(wctx, func() (string, bool) { return clientSocket(front, home) })
	if !ok {
		return Server{}, nil, false
	}
	c, srv, ok := dial(wctx, sock)
	if !ok {
		return Server{}, nil, false
	}
	r := bufio.NewReaderSize(c, 4096)
	if _, err := c.Write([]byte(subscribe)); err != nil {
		_ = c.Close()
		return Server{}, nil, false
	}
	first, ok := readBounded(r)
	var ack struct {
		ID     string `json:"id"`
		Result *struct {
			Type string `json:"type"`
		} `json:"result"`
	}
	if !ok || json.Unmarshal(bytes.TrimSpace(first), &ack) != nil || ack.ID != "lem" || ack.Result == nil ||
		ack.Result.Type != "subscription_started" {
		_ = c.Close()
		return Server{}, nil, false
	}
	// From here the watch lasts as long as ctx: events come when they come.
	_ = c.SetDeadline(time.Time{})
	ch := make(chan struct{}, 1)
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	go func() {
		defer close(ch)
		defer stop()
		defer c.Close()
		for {
			if _, ok := readBounded(r); !ok {
				return
			}
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}()
	return srv, ch, true
}

// readBounded is the next line, if it is at most maxAnswer long.
func readBounded(r *bufio.Reader) ([]byte, bool) {
	var line []byte
	for {
		p, err := r.ReadSlice('\n')
		line = append(line, p...)
		if len(line) > maxAnswer {
			return nil, false
		}
		if err == nil {
			return line, true
		}
		if err != bufio.ErrBufferFull {
			return nil, false
		}
	}
}

// validPane is a pane's id as herdr makes them, "w1:p2": short, and nothing that could be read as
// more than a name.
func validPane(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == ':' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func envMap(env []string) map[string]string {
	vars := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			vars[k] = v
		}
	}
	return vars
}
