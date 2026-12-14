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

const SocketMode = 0o660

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

const TokenFile = "admin.token"

// The directory's setgid bit gives the file the lem-admin group.
const TokenMode = 0o640

// Renamed over the old file, so an earlier start's token stops working. Never logged.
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

func Peer(ctx context.Context) string {
	s, _ := ctx.Value(peerKey{}).(string)
	return s
}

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
