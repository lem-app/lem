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

// Shell is the process that leads a pane's session. It names the pane: herdr gives a pane another
// id when it is moved, and is another process itself once it has updated in place, and the shell
// stays through both. It says nothing of the server that names it: one can name a shell another
// server has.
type Shell struct {
	PID   int
	Start uint64
}

// PaneOf is the herdr pane process pid runs in, by its shell, and its server, when herdr says that
// shell leads pid's session. Only herdr's answer, checked against the kernel, makes it so: pid's
// environment says which herdr to ask, and which pane it was when its shell began. A herdr that
// updated in place after that pane was moved no longer knows it by that id, and is asked for each it
// has. None on any doubt.
func PaneOf(ctx context.Context, pid int) (Server, Shell, bool) {
	if pid <= 1 {
		return Server{}, Shell{}, false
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
		return Server{}, Shell{}, false
	}
	sid, err := sessionOf(pid)
	if err != nil {
		return Server{}, Shell{}, false
	}
	// herdr holds the shell unreaped: its number is no other's.
	if srv, shell, ok := shellOf(ctx, w.sock, map[string]string{"pane_id": w.pane}); ok && shell.PID == sid {
		return srv, shell, true
	}
	for _, pane := range panesAt(ctx, w.sock) {
		if srv, shell, ok := shellOf(ctx, w.sock, map[string]string{"pane_id": pane}); ok && shell.PID == sid {
			return srv, shell, true
		}
	}
	return Server{}, Shell{}, false
}

// panesAt are the ids of the panes the server at sock has.
func panesAt(ctx context.Context, sock string) (ids []string) {
	line, _, ok := call(ctx, sock, `{"id":"lem","method":"pane.list","params":{}}`+"\n")
	var a struct {
		ID     string `json:"id"`
		Result struct {
			Type  string `json:"type"`
			Panes []struct {
				PaneID string `json:"pane_id"`
			} `json:"panes"`
		} `json:"result"`
	}
	if !ok || json.Unmarshal(bytes.TrimSpace(line), &a) != nil || a.ID != "lem" || a.Result.Type != "pane_list" {
		return nil
	}
	for _, p := range a.Result.Panes {
		ids = append(ids, p.PaneID)
	}
	return ids
}

// Focus is the pane in focus in the server that the herdr client front is attached to, by its
// shell, and that server.
func Focus(ctx context.Context, front int, home string) (Server, Shell, bool) {
	if front <= 1 {
		return Server{}, Shell{}, false
	}
	ctx, cancel := context.WithTimeout(ctx, Wait)
	defer cancel()
	sock, ok := inTime(ctx, func() (string, bool) { return clientSocket(front, home) })
	if !ok {
		return Server{}, Shell{}, false
	}
	return shellOf(ctx, sock, map[string]string{})
}

// shellOf asks the server at sock for the shell of the pane params name, the one in focus when they
// name none.
func shellOf(ctx context.Context, sock string, params map[string]string) (Server, Shell, bool) {
	req, _ := json.Marshal(map[string]any{"id": "lem", "method": "pane.process_info", "params": params})
	line, srv, ok := call(ctx, sock, string(req)+"\n")
	if !ok {
		return Server{}, Shell{}, false
	}
	var a struct {
		ID     string `json:"id"`
		Result *struct {
			Type string `json:"type"`
			Info *struct {
				ShellPID int `json:"shell_pid"`
			} `json:"process_info"`
		} `json:"result"`
	}
	if json.Unmarshal(bytes.TrimSpace(line), &a) != nil || a.ID != "lem" || a.Result == nil ||
		a.Result.Type != "pane_process_info" || a.Result.Info == nil || a.Result.Info.ShellPID <= 1 {
		return Server{}, Shell{}, false
	}
	start, ok := startOf(a.Result.Info.ShellPID)
	return srv, Shell{a.Result.Info.ShellPID, start}, ok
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
