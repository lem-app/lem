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

package loopback

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

type Resolver struct {
	ProcRoot string
}

var _ provider.UpstreamResolver = Resolver{}

func (Resolver) Kind() resource.UpstreamKind { return resource.UpstreamLoopback }

func (r Resolver) Capabilities(context.Context) provider.Capabilities {
	c := provider.Capabilities{Provider: "loopback", Has: map[provider.Capability]bool{}}
	root := r.ProcRoot
	if root == "" {
		root = "/proc"
	}
	if err := tablesReadable(root); err != nil {
		c.Reason = "listener table not readable"
		return c
	}
	c.Available = true
	c.Has[provider.CapAppLoopback] = true
	return c
}

func tablesReadable(root string) error {
	if root == "/proc" {
		if _, ok, err := systemTables(); ok {
			return err
		}
	}
	_, err := os.Stat(root + "/net/tcp")
	return err
}

func (Resolver) Validate(u resource.Upstream) error { return resource.ValidateUpstream(u) }

func (Resolver) Resolve(_ context.Context, u resource.Upstream) (provider.Target, error) {
	if err := resource.ValidateUpstream(u); err != nil {
		return provider.Target{}, resource.Errorf(resource.ErrNotResolvable, "upstream is not resolvable", err.Error())
	}
	return provider.Target{Addr: u.Addr}, nil
}

func NewTransport(g Guard) *http.Transport {
	return &http.Transport{
		Proxy:               nil,
		DialContext:         g.Dialer(10 * time.Second).DialContext,
		DisableCompression:  true,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     90 * time.Second,
	}
}

type Upstream struct {
	target    netip.AddrPort
	guard     Guard
	rt        http.RoundTripper
	clientIP  netip.Addr
	appOrigin string

	ctx    context.Context
	cancel context.CancelFunc

	mu  sync.Mutex
	wss []*websocket.Conn
}

// X-Forwarded-For comes from what the engine knows, never from the browser; appOrigin
// never comes from the stream open.
func NewUpstream(t provider.Target, g Guard, rt http.RoundTripper, clientIP netip.Addr, appOrigin string) *Upstream {
	ctx, cancel := context.WithCancel(context.Background())
	return &Upstream{target: t.Addr, guard: g, rt: rt, clientIP: clientIP, appOrigin: appOrigin, ctx: ctx, cancel: cancel}
}

func (u *Upstream) UpstreamOrigin() string { return "http://" + u.target.String() }

func forbiddenOrigin(o string) error {
	return resource.Errorf(resource.ErrPermissionDenied, "origin not allowed", o)
}

// Only exact matches of the app's origin are rewritten; an unsafe method or upgrade with any
// other Origin ("null" included) is refused before anything reaches the upstream.
func (u *Upstream) applyOrigin(h http.Header, method string, upgrade bool) error {
	own, up := u.appOrigin, u.UpstreamOrigin()
	if ref := h.Get("Referer"); own != "" && (ref == own || strings.HasPrefix(ref, own+"/")) {
		h.Set("Referer", up+strings.TrimPrefix(ref, own))
	}
	vals := h.Values("Origin")
	switch {
	case len(vals) == 0:
		return nil
	case len(vals) == 1 && own != "" && vals[0] == own:
		h.Set("Origin", up)
		return nil
	}
	safe := !upgrade && (method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions) &&
		!methodOverride(h)
	if safe && len(vals) == 1 {
		return nil
	}
	return forbiddenOrigin(strings.Join(vals, ","))
}

func (u *Upstream) Done() <-chan struct{} { return u.ctx.Done() }

func (u *Upstream) Close() error {
	u.cancel()
	u.mu.Lock()
	ws := u.wss
	u.wss = nil
	u.mu.Unlock()
	for _, c := range ws {
		_ = c.Close()
	}
	return nil
}

func (u *Upstream) merged(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(u.ctx, cancel)
	return ctx, func() { stop(); cancel() }
}

// Nothing is followed: redirects are returned as is.
func (u *Upstream) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil || req.URL.Opaque != "" || (req.URL.Path != "" && req.URL.Path[0] != '/') {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "request path must be absolute", "")
	}
	if RefusedMethod(req.Method) || RefusedOverride(req.Header) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "method not allowed", "")
	}
	ctx, done := u.merged(req.Context())
	out := req.Clone(ctx)
	out.URL = &url.URL{Scheme: "http", Host: u.target.String(), Path: req.URL.Path, RawPath: req.URL.RawPath, RawQuery: req.URL.RawQuery}
	if out.URL.Path == "" {
		out.URL.Path = "/"
	}
	out.Host = u.target.String()
	out.RequestURI = ""
	out.Header = FilterRequestHeaders(req.Header, u.clientIP)
	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	if err := u.applyOrigin(out.Header, method, false); err != nil {
		done()
		return nil, err
	}
	resp, err := u.rt.RoundTrip(out)
	if err != nil {
		done()
		return nil, AsResourceError(err)
	}
	resp.Body = &doneBody{ReadCloser: resp.Body, done: done}
	return resp, nil
}

// Browsers cannot send these, so nothing legitimate breaks; CONNECT would make a forward-proxy
// app a tunnel to anywhere. Any case: some servers fold the method.
func RefusedMethod(m string) bool {
	for _, x := range []string{http.MethodConnect, http.MethodTrace, "TRACK"} {
		if strings.EqualFold(m, x) {
			return true
		}
	}
	return false
}

var overrideHeaders = []string{"x-http-method-override", "x-http-method", "x-method-override"}

// An app that honours the header would take the request for the refused method.
func RefusedOverride(h http.Header) bool {
	for k, vs := range h {
		if !slices.Contains(overrideHeaders, normHeader(k)) {
			continue
		}
		for _, v := range vs {
			for _, m := range strings.Split(v, ",") {
				if RefusedMethod(strings.TrimSpace(m)) {
					return true
				}
			}
		}
	}
	return false
}

type doneBody struct {
	io.ReadCloser
	once sync.Once
	done func()
}

func (b *doneBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(b.done)
	return err
}

func (u *Upstream) DialWebSocket(ctx context.Context, path, rawQuery string, h http.Header) (*websocket.Conn, *http.Response, error) {
	if path == "" || path[0] != '/' {
		return nil, nil, resource.Errorf(resource.ErrInvalidArgument, "request path must be absolute", "")
	}
	hdr := http.Header{}
	for _, k := range []string{"Cookie", "Origin"} {
		for _, v := range headerValues(h, k) {
			hdr.Add(k, v)
		}
	}
	if err := u.applyOrigin(hdr, http.MethodGet, true); err != nil {
		return nil, nil, err
	}
	var subs []string
	for _, v := range headerValues(h, "Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			if p = strings.TrimSpace(p); p != "" {
				subs = append(subs, p)
			}
		}
	}
	if u.clientIP.IsValid() {
		hdr.Set("X-Forwarded-For", u.clientIP.Unmap().String())
	}
	d := websocket.Dialer{
		NetDialContext:   u.guard.Dialer(10 * time.Second).DialContext,
		Proxy:            nil,
		HandshakeTimeout: 10 * time.Second,
		Subprotocols:     subs,
	}
	target := url.URL{Scheme: "ws", Host: u.target.String(), Path: path, RawQuery: rawQuery}
	mctx, done := u.merged(ctx)
	defer done()
	c, resp, err := d.DialContext(mctx, target.String(), hdr)
	if err != nil {
		if resp != nil {
			return nil, resp, AsResourceError(err)
		}
		return nil, nil, AsResourceError(err)
	}
	u.mu.Lock()
	if u.ctx.Err() != nil {
		u.mu.Unlock()
		_ = c.Close()
		return nil, nil, resource.Errorf(resource.ErrUnavailable, "stream closed", "")
	}
	u.wss = append(u.wss, c)
	u.mu.Unlock()
	return c, resp, nil
}

// h may come from a SYN map without canonical keys.
func headerValues(h http.Header, name string) []string {
	var out []string
	for k, vs := range h {
		if strings.EqualFold(k, name) {
			out = append(out, vs...)
		}
	}
	return out
}

var hopByHop = []string{"connection", "proxy-connection", "keep-alive", "proxy-authenticate",
	"proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"}

// Express, Rails or Laravel turn this into another method, so the request is unsafe whatever its method.
func methodOverride(h http.Header) bool {
	for k := range h {
		switch normHeader(k) {
		case "x-http-method-override", "x-method-override", "x-http-method":
			return true
		}
	}
	return false
}

// CGI, WSGI and Rack map names to HTTP_* case-insensitively with '_' equal to '-', so
// X_Forwarded_For must be stripped like X-Forwarded-For.
func normHeader(k string) string { return strings.ReplaceAll(strings.ToLower(k), "_", "-") }

// No engine, dashboard or control-plane credential ever reaches the upstream.
func FilterRequestHeaders(in http.Header, clientIP netip.Addr) http.Header {
	drop := map[string]bool{"host": true}
	for _, h := range hopByHop {
		drop[h] = true
	}
	for k, vs := range in {
		if normHeader(k) != "connection" {
			continue
		}
		for _, v := range vs {
			for _, tok := range strings.Split(v, ",") {
				drop[normHeader(strings.TrimSpace(tok))] = true
			}
		}
	}
	out := http.Header{}
	for k, vs := range in {
		lk := normHeader(k)
		// No request names a Lem user, whoever sends it.
		if drop[lk] || lk == "forwarded" || lk == "x-real-ip" || strings.HasPrefix(lk, "lem-") ||
			strings.HasPrefix(lk, "x-lem-") || strings.HasPrefix(lk, "x-forwarded-") {
			continue
		}
		for _, v := range vs {
			out.Add(k, v)
		}
	}
	if clientIP.IsValid() {
		out.Set("X-Forwarded-For", clientIP.Unmap().String())
	}
	return out
}
