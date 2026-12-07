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

// Package loopback is the ADR-0004 §4.2 app upstream: one fixed loopback
// address and port per route, a dial-time guard that re-checks the address,
// the port and the listener's UID at every dial, and an HTTP round-tripper
// and WebSocket dialer that can reach nothing else.
//
// None of the fork's proxy (internal/engine/streamtype/http.go) is used:
// not its probe, its redirect following, its dynamic targets or its
// framing. The SWSP framing of a request or a WebSocket onto a stream is
// left to the integration task, which drives Upstream.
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

// Resolver implements provider.UpstreamResolver for loopback upstreams.
type Resolver struct {
	ProcRoot string // "/proc" when empty
}

var _ provider.UpstreamResolver = Resolver{}

func (Resolver) Kind() resource.UpstreamKind { return resource.UpstreamLoopback }

// Capabilities implements UpstreamResolver: the listener check needs
// /proc/net/tcp, so the resolver is available only where it can be read.
// On darwin it needs the pcblist_n table, read and parsed in full.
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

// tablesReadable is the Capabilities check: the system's pcblist_n table
// parses (darwin), or <root>/net/tcp exists.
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

// NewTransport is the per-route HTTP transport: guarded dials, no proxy
// from the environment, no TLS, no transparent decompression.
func NewTransport(g Guard) *http.Transport {
	return &http.Transport{
		Proxy:               nil,
		DialContext:         g.Dialer(10 * time.Second).DialContext,
		DisableCompression:  true,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     90 * time.Second,
	}
}

// Upstream is one admitted app stream's way to its route's upstream. It
// is closed by the engine when the stream's lease ends or is revoked and
// when the app is deleted; Close cancels in-flight requests and closes
// WebSocket connections opened through it.
type Upstream struct {
	target    netip.AddrPort
	guard     Guard
	rt        http.RoundTripper
	clientIP  netip.Addr
	appOrigin string // the resource's own app origin, from the engine's configuration

	ctx    context.Context
	cancel context.CancelFunc

	mu  sync.Mutex
	wss []*websocket.Conn
}

// NewUpstream binds a stream to target through guard. rt is the route's
// shared transport (NewTransport). clientIP, when valid, is stamped as
// X-Forwarded-For (the fork's XFF rule: set from what the engine knows,
// never from the browser); otherwise X-Forwarded-For is removed.
// appOrigin is the app resource's own origin, which the caller computes
// from the engine's configuration and the lease's single resource, never
// from the stream open (applyOrigin).
func NewUpstream(t provider.Target, g Guard, rt http.RoundTripper, clientIP netip.Addr, appOrigin string) *Upstream {
	ctx, cancel := context.WithCancel(context.Background())
	return &Upstream{target: t.Addr, guard: g, rt: rt, clientIP: clientIP, appOrigin: appOrigin, ctx: ctx, cancel: cancel}
}

// UpstreamOrigin is the upstream's own origin: http, the literal address,
// the port.
func (u *Upstream) UpstreamOrigin() string { return "http://" + u.target.String() }

// forbiddenOrigin refuses an unsafe request or a WebSocket upgrade whose
// Origin is present and not the app's own: a 403 for the browser.
func forbiddenOrigin(o string) error {
	return resource.Errorf(resource.ErrPermissionDenied, "origin not allowed", o)
}

// applyOrigin is the architect's Origin rule (ADR-0003 §6, ADR-0004
// §6.3), applied to headers already filtered:
//
//   - Origin exactly the app's own origin: rewritten to the upstream's own
//     origin, so an upstream that compares Origin with Host accepts it;
//   - a Referer whose origin part is exactly the app's origin (the origin
//     itself, or followed by '/'): that part rewritten the same way;
//   - an unsafe method (anything but GET, HEAD and OPTIONS) or a WebSocket
//     upgrade with an Origin that is present and different, "null"
//     included: refused, before anything reaches the upstream;
//   - a safe method with a foreign Origin: forwarded with Origin unchanged;
//   - no Origin: forwarded as is.
//
// Only exact matches are rewritten. More than one Origin value is refused.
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

// Done is closed when the stream has been closed.
func (u *Upstream) Done() <-chan struct{} { return u.ctx.Done() }

// Close ends the stream.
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

// merged returns a context cancelled with either parent or the stream.
func (u *Upstream) merged(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(u.ctx, cancel)
	return ctx, func() { stop(); cancel() }
}

// RoundTrip sends one request to the fixed upstream. Only req's method,
// path, query, headers and body are used: the scheme is http, the host
// and the Host header are the route's literal address (ADR-0004 §6.3), and
// headers are filtered by FilterRequestHeaders and then by the Origin rule
// (applyOrigin). The response, redirects included, is returned as is:
// nothing is followed. Errors are *resource.Error: foreign_listener means
// a 502 for the browser, permission_denied (a refused Origin) a 403.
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

// RefusedMethod reports CONNECT, TRACE and TRACK, in any letter case,
// which no app request may use, the owner's included (ADR-0013 §6.3):
// browsers cannot send them (Fetch's forbidden methods), so nothing
// legitimate breaks, and CONNECT would make an app that is a forward proxy
// a tunnel to anywhere. Any case, as some servers fold the method.
func RefusedMethod(m string) bool {
	for _, x := range []string{http.MethodConnect, http.MethodTrace, "TRACK"} {
		if strings.EqualFold(m, x) {
			return true
		}
	}
	return false
}

// overrideHeaders are the method-override headers apps and frameworks
// honour (normHeader's spelling).
var overrideHeaders = []string{"x-http-method-override", "x-http-method", "x-method-override"}

// RefusedOverride reports a request whose method-override header, in any
// spelling of its name, names a refused method (RefusedMethod): an app
// that honours the header would otherwise take it for that method. Any
// other override value passes untouched.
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

// DialWebSocket opens a WebSocket to the fixed upstream at path and query
// with the headers ADR-0004 §6.3 lists: cookie and origin from h, and the
// subprotocols of sec-websocket-protocol. Everything else in h is
// dropped. The Origin rule applies as to an unsafe method: the app's own
// origin is rewritten to the upstream's, and any other Origin refuses the
// upgrade before it is dialled. The selected subprotocol is the returned connection's
// Subprotocol(), for the browser. The connection is closed with the
// stream.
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

// headerValues reads h case-insensitively (the integration may build h
// from a SYN map without canonical keys).
func headerValues(h http.Header, name string) []string {
	var out []string
	for k, vs := range h {
		if strings.EqualFold(k, name) {
			out = append(out, vs...)
		}
	}
	return out
}

// hopByHop are the RFC 9110 §7.6.1 connection-specific headers.
var hopByHop = []string{"connection", "proxy-connection", "keep-alive", "proxy-authenticate",
	"proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"}

// methodOverride reports whether h carries a method-override header,
// which Express, Rails or Laravel would turn into another method: such a
// request is unsafe for the Origin rule whatever its method (review 2).
// Names are matched like every drop rule (normHeader).
func methodOverride(h http.Header) bool {
	for k := range h {
		switch normHeader(k) {
		case "x-http-method-override", "x-method-override", "x-http-method":
			return true
		}
	}
	return false
}

// normHeader folds a header name the way CGI, WSGI and Rack servers do
// when they map it to HTTP_*: case-insensitively, with '_' equal to '-'.
// Every drop rule matches on this form, so X_Forwarded_For and
// x_lem_token are stripped like their dashed spellings (review 1 S6).
// Such headers are stripped, not refused, like the dashed ones.
func normHeader(k string) string { return strings.ReplaceAll(strings.ToLower(k), "_", "-") }

// FilterRequestHeaders returns the headers an upstream may receive
// (ADR-0004 §4.2): no Lem-*, X-Lem-*, Forwarded, X-Forwarded-* or X-Real-IP, no
// hop-by-hop header or header nominated in Connection, no Host. Nothing is
// added except X-Forwarded-For from clientIP; no engine, dashboard or
// control-plane credential ever is.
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
		// Lem-* (ADR-0013 §6.3, F4): no request names a Lem user, whoever
		// sends it; publishing adds its own headers after this strip.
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
