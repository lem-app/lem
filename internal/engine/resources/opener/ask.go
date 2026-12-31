// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package opener

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Ask is the helper's end: whether, within two seconds, a page of the owner's shows them the
// question whether to open address. It does not wait for what they say to it.
func Ask(ctx context.Context, sock, address string) bool {
	if !wire.OpenAddress(address) {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	for {
		switch once(ctx, sock, address) {
		case shown:
			return true
		case again:
			select {
			case <-ctx.Done():
				return false
			case <-time.After(20 * time.Millisecond):
			}
		default:
			return false
		}
	}
}

func once(ctx context.Context, sock, address string) (state string) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "unix", sock)
	if err != nil {
		return no
	}
	defer c.Close()
	// The address may hold a secret: another user's program is not told it.
	if !peer.Ours("open socket", c.(*net.UnixConn), sock, os.Geteuid(), peer.User) {
		return no
	}
	end, _ := ctx.Deadline()
	_ = c.SetDeadline(end)
	e := json.NewEncoder(c)
	e.SetEscapeHTML(false)
	if e.Encode(request{V: 1, URL: address}) != nil {
		return no
	}
	line, err := bufio.NewReader(c).ReadBytes('\n')
	var r reply
	if err != nil || json.Unmarshal(line, &r) != nil {
		return no
	}
	return r.State
}
