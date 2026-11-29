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

package auth

import (
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

// Every call to a provider (OIDC discovery, keys and code exchange;
// GitHub's code exchange, API calls and token revocation) goes through one
// client with a deadline and a cap on what it reads, so a stalled or
// flooding provider holds a callback for at most ProviderTimeout and
// MaxProviderBody bytes (review sign-in-1, S3).
const (
	ProviderTimeout = 15 * time.Second
	MaxProviderBody = 1 << 20
)

// errProviderBody is a provider answer over MaxProviderBody.
var errProviderBody = errors.New("auth: provider answer too large")

// providerClient wraps base (nil: a fresh transport) with the deadline and
// the body cap. base's own transport and TLS settings are kept (tests trust
// their servers through it).
func providerClient(base *http.Client, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = ProviderTimeout
	}
	rt := http.RoundTripper(&http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
		MaxIdleConns:          16,
		IdleConnTimeout:       90 * time.Second,
		ForceAttemptHTTP2:     true,
	})
	if base != nil && base.Transport != nil {
		rt = base.Transport
	}
	c := &http.Client{Transport: capped{rt}, Timeout: timeout}
	if base != nil {
		c.Jar, c.CheckRedirect = base.Jar, base.CheckRedirect
		if base.Timeout != 0 && base.Timeout < timeout {
			c.Timeout = base.Timeout
		}
	}
	return c
}

// capped refuses to read more than MaxProviderBody of any answer.
type capped struct{ next http.RoundTripper }

func (c capped) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := c.next.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	resp.Body = &cappedBody{rc: resp.Body, left: MaxProviderBody}
	return resp, nil
}

type cappedBody struct {
	rc   io.ReadCloser
	left int64
}

func (b *cappedBody) Read(p []byte) (int, error) {
	if b.left <= 0 {
		// One byte more tells a body of exactly the cap from a longer one.
		var one [1]byte
		if n, _ := b.rc.Read(one[:]); n > 0 {
			return 0, errProviderBody
		}
		return 0, io.EOF
	}
	if int64(len(p)) > b.left {
		p = p[:b.left]
	}
	n, err := b.rc.Read(p)
	b.left -= int64(n)
	return n, err
}

func (b *cappedBody) Close() error { return b.rc.Close() }
