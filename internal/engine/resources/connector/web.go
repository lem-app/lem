// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"slices"
	"strings"
	"time"
)

type forwarderKey struct{}

// web is what answers at an http port. A browser on this machine sends there what any web page tells it to,
// so each request is looked at before anything of it goes to the service. Every one of a connection is: a
// browser may send those of different pages on one.
func (s *server) web(p *port) *http.Server {
	hosts := []string{
		fmt.Sprintf("127.0.0.1:%d", p.of.Port),
		fmt.Sprintf("localhost:%d", p.of.Port),
		fmt.Sprintf("%s.%s.localhost:%d", p.of.Name, p.of.Machine, p.of.Port),
	}
	return &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !ours(r, hosts) {
				p.refused.Add(1)
				http.Error(w, "Only programs on this computer, and pages opened at this address, can use it.", http.StatusForbidden)
				return
			}
			r.Context().Value(forwarderKey{}).(http.Handler).ServeHTTP(w, r)
		}),
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, forwarderKey{}, s.forwards(c.(*local), p.of))
		},
	}
}

func ours(r *http.Request, hosts []string) bool {
	// Another name for 127.0.0.1 is one a page of another site gave it (DNS rebinding).
	if !slices.Contains(hosts, r.Host) {
		return false
	}
	for _, origin := range r.Header["Origin"] {
		if host, plain := strings.CutPrefix(origin, "http://"); !plain || !slices.Contains(hosts, host) {
			return false
		}
	}
	for _, site := range r.Header["Sec-Fetch-Site"] {
		if site != "same-origin" && site != "none" {
			return false
		}
	}
	return true
}

// forwards has a stream to the service for the connection l, as a tcp port has, and another only where the
// service has ended that one.
func (s *server) forwards(l *local, v Service) http.Handler {
	end := func(err error) {
		if err != nil && err != io.EOF {
			l.cut.Store(true)
		}
	}
	proxy := &httputil.ReverseProxy{
		Transport: &http.Transport{
			DisableCompression: true,
			DialContext: func(context.Context, string, string) (net.Conn, error) {
				st, err := s.Open(l.ctx, v.ID)
				if err != nil {
					return nil, &Refusal{Code: s.why(v.ID, err)}
				}
				return &far{Stream: st, l: l, unset: context.AfterFunc(l.ctx, func() { _ = st.Close() })}, nil
			},
		},
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host, r.Out.URL.RawQuery = "http", "service", r.In.URL.RawQuery
		},
		FlushInterval: -1,
		ModifyResponse: func(r *http.Response) error {
			if b, ok := r.Body.(upgradedBody); ok {
				r.Body = upgraded{b, end}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			why := Failed
			if no := (*Refusal)(nil); errors.As(err, &no) {
				why = no.Code
			}
			http.Error(w, "Lem: "+why.Of(v.Name, v.Machine), http.StatusBadGateway)
		},
		// What it would log has the other machine's words in it.
		ErrorLog: log.New(io.Discard, "", 0),
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			// An answer that broke off, which the server then closes the connection for.
			if e := recover(); e != nil {
				l.cut.Store(true)
				panic(e)
			}
		}()
		proxy.ServeHTTP(w, r)
	})
}

type upgradedBody interface {
	io.ReadWriteCloser
	CloseWrite() error
}

// upgraded is a connection that has become a WebSocket or the like, whose end says nothing by itself.
type upgraded struct {
	upgradedBody
	end func(error)
}

func (u upgraded) Read(p []byte) (int, error) {
	n, err := u.upgradedBody.Read(p)
	u.end(err)
	return n, err
}

func (u upgraded) Write(p []byte) (int, error) {
	n, err := u.upgradedBody.Write(p)
	u.end(err)
	return n, err
}

// far is a stream as the connection that net/http asks for.
type far struct {
	Stream
	l     *local
	unset func() bool
}

func (f *far) Close() error {
	f.unset()
	return f.Stream.Close()
}

func (f *far) LocalAddr() net.Addr              { return f.l.LocalAddr() }
func (f *far) RemoteAddr() net.Addr             { return f.l.RemoteAddr() }
func (f *far) SetDeadline(time.Time) error      { return os.ErrNoDeadline }
func (f *far) SetReadDeadline(time.Time) error  { return os.ErrNoDeadline }
func (f *far) SetWriteDeadline(time.Time) error { return os.ErrNoDeadline }
