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

package adminweb

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// SocketMode is the socket's mode: its owner (the server) and its group
// (the operators the bundle admits, ADR-0012 §2.1), no one else.
const SocketMode = 0o660

// Listen creates the Unix socket at path, replacing a stale socket left by
// an earlier run (and nothing else: a file there that is not a socket is
// an error), with SocketMode. There is no TCP listener.
func Listen(path string) (net.Listener, error) {
	if st, err := os.Lstat(path); err == nil {
		if st.Mode().Type() != fs.ModeSocket {
			return nil, fmt.Errorf("adminweb: %s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, fmt.Errorf("adminweb: remove stale socket: %w", err)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("adminweb: %w", err)
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, fmt.Errorf("adminweb: listen %s: %w", path, err)
	}
	if err := os.Chmod(path, SocketMode); err != nil {
		l.Close()
		return nil, fmt.Errorf("adminweb: chmod %s: %w", path, err)
	}
	return l, nil
}

// TokenFile is the access token's file, beside the socket.
const TokenFile = "admin.token"

// TokenMode is the token file's mode: its owner (the server) and the
// directory's group (lem-admin, by the directory's setgid bit) read it.
const TokenMode = 0o640

// WriteToken makes a new access token (32 random bytes, base64url) and
// writes it to dir/TokenFile with TokenMode, replacing the file whole
// (a temporary file renamed over it), so the token of an earlier start
// stops working when this one starts. The token is never logged.
func WriteToken(dir string) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("adminweb: token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(b)
	f, err := os.CreateTemp(dir, "."+TokenFile+"-*")
	if err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			f.Close()
			os.Remove(tmp)
		}
	}()
	if err := f.Chmod(TokenMode); err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	if _, err := f.WriteString(token + "\n"); err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	if err := f.Sync(); err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	if err := f.Close(); err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	if err := os.Rename(tmp, filepath.Join(dir, TokenFile)); err != nil {
		return "", fmt.Errorf("adminweb: token file: %w", err)
	}
	ok = true
	return token, nil
}

type peerKey struct{}

// Peer is the user id of the process at the other end of the request's
// Unix connection (SO_PEERCRED): through `ssh -L`, the operator's login
// on the server. "" when unknown (not a Unix connection).
func Peer(ctx context.Context) string {
	s, _ := ctx.Value(peerKey{}).(string)
	return s
}

// WithPeer is ctx carrying the peer uid, as Server's ConnContext sets it.
func WithPeer(ctx context.Context, uid uint32) context.Context {
	return context.WithValue(ctx, peerKey{}, strconv.FormatUint(uint64(uid), 10))
}

func connContext(ctx context.Context, c net.Conn) context.Context {
	if uc, ok := c.(*net.UnixConn); ok {
		if uid, ok := peerUID(uc); ok {
			return WithPeer(ctx, uid)
		}
	}
	return ctx
}

// Server is the admin dashboard's HTTP server behind the loopback door,
// admitting API requests that carry token; each request knows its peer's
// uid (Peer).
func Server(h http.Handler, token string) *http.Server {
	return &http.Server{
		Handler:           LoopbackDoor(h, token),
		ConnContext:       connContext,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
}
