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

// Command fakeaws is the bundle test's stand-in for AWS and DNS
// (scripts/bundle-test.sh, deploy/test/): tests only, never deployed.
//
//	fakeaws serve   the Route 53 API lego's route53 provider calls, every
//	                call decided by the IAM policy the operator is told to
//	                attach (deploy/aws/route53-acme-policy.json, rendered),
//	                and the zone's authoritative DNS server, which is also
//	                the only resolver of the test's world
//	fakeaws echo    a plain-HTTP backend that answers with what reached it,
//	                put in lem-control's place behind the production nginx
//
// Environment for serve:
//
//	FAKEAWS_ZONE        the zone apex, e.g. lem.test (required)
//	FAKEAWS_ZONE_ID     its hosted zone id (required)
//	FAKEAWS_RECORDS     A records: space-separated name=address, "*." wildcards allowed
//	FAKEAWS_STATIC_ZONES other zone apexes served from FAKEAWS_RECORDS and
//	                    FAKEAWS_CNAMES only, never written through the API
//	                    (a domain whose DNS is elsewhere), space-separated
//	FAKEAWS_CNAMES      CNAME records: space-separated name=target
//	FAKEAWS_VIEWS       per-client A records: space-separated client/name=address
//	FAKEAWS_SELF_IP     this server's address: ns.<zone> (required)
//	FAKEAWS_POLICY      the IAM policy file (required)
//	FAKEAWS_ACCESS_KEY  the one access key id accepted (required)
//	FAKEAWS_LOG         a file to append one JSON line per call and query to
//	FAKEAWS_HTTP        the API's listen address (default :8080)
//	FAKEAWS_DNS         the DNS listen address, UDP and TCP (default :53)
//
// Environment for echo: ECHO_LISTEN (default :8082).
package main

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

func main() {
	var err error
	switch {
	case len(os.Args) == 2 && os.Args[1] == "serve":
		err = serve()
	case len(os.Args) == 2 && os.Args[1] == "echo":
		addr := os.Getenv("ECHO_LISTEN")
		if addr == "" {
			addr = ":8082"
		}
		slog.Info("fakeaws echo: listening", "addr", addr)
		err = (&http.Server{Addr: addr, Handler: Echo{}, ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 2 << 20}).ListenAndServe()
	default:
		err = fmt.Errorf("usage: fakeaws serve | fakeaws echo")
	}
	if err != nil {
		slog.Error("fakeaws", "err", err)
		os.Exit(1)
	}
}

func serve() error {
	need := func(name string) (string, error) {
		v := os.Getenv(name)
		if v == "" {
			return "", fmt.Errorf("%s is required", name)
		}
		return v, nil
	}
	var cfg [5]string
	for i, n := range []string{"FAKEAWS_ZONE", "FAKEAWS_ZONE_ID", "FAKEAWS_SELF_IP", "FAKEAWS_POLICY", "FAKEAWS_ACCESS_KEY"} {
		v, err := need(n)
		if err != nil {
			return err
		}
		cfg[i] = v
	}
	raw, err := os.ReadFile(cfg[3])
	if err != nil {
		return err
	}
	policy, err := LoadPolicy(raw)
	if err != nil {
		return err
	}
	records, err := ParseRecords(os.Getenv("FAKEAWS_RECORDS"))
	if err != nil {
		return err
	}
	zone := NewZone(cfg[1], cfg[0], nil)
	d := &DNS{Zone: zone, SelfIP: cfg[2]}
	for _, apex := range strings.Fields(os.Getenv("FAKEAWS_STATIC_ZONES")) {
		d.Static = append(d.Static, NewZone("", apex, nil))
	}
	for name, ip := range records {
		z := d.ZoneOf(name)
		if z == nil {
			return fmt.Errorf("FAKEAWS_RECORDS: %s is in no zone served", name)
		}
		z.SetA(name, ip)
	}
	for _, f := range strings.Fields(os.Getenv("FAKEAWS_CNAMES")) {
		name, target, ok := strings.Cut(f, "=")
		z := d.ZoneOf(name)
		if !ok || target == "" || z == nil {
			return fmt.Errorf("FAKEAWS_CNAMES: %q is not name=target with name in a zone served", f)
		}
		z.SetCNAME(name, target)
	}
	logf, err := newLogger(os.Getenv("FAKEAWS_LOG"))
	if err != nil {
		return err
	}
	views := map[string]map[string]string{}
	for _, f := range strings.Fields(os.Getenv("FAKEAWS_VIEWS")) {
		client, rec, ok := strings.Cut(f, "/")
		one, err := ParseRecords(rec)
		if !ok || net.ParseIP(client) == nil || err != nil {
			return fmt.Errorf("FAKEAWS_VIEWS: %q is not client/name=IPv4", f)
		}
		if views[client] == nil {
			views[client] = map[string]string{}
		}
		for k, v := range one {
			views[client][canonical(k)] = v
		}
	}
	d.Views, d.Log = views, logf
	api := &API{Zone: zone, Policy: policy, AccessKey: cfg[4], Log: logf}
	dnsAddr, httpAddr := or(os.Getenv("FAKEAWS_DNS"), ":53"), or(os.Getenv("FAKEAWS_HTTP"), ":8080")
	udp, err := net.ListenPacket("udp", dnsAddr)
	if err != nil {
		return err
	}
	tcp, err := net.Listen("tcp", dnsAddr)
	if err != nil {
		return err
	}
	errc := make(chan error, 3)
	go func() { errc <- d.ServeUDP(udp) }()
	go func() { errc <- d.ServeTCP(tcp) }()
	go func() {
		errc <- (&http.Server{Addr: httpAddr, Handler: api, ReadHeaderTimeout: 10 * time.Second}).ListenAndServe()
	}()
	slog.Info("fakeaws: serving", "zone", zone.Apex, "dns", dnsAddr, "api", httpAddr, "records", len(records))
	return <-errc
}

// ParseRecords reads FAKEAWS_RECORDS.
func ParseRecords(s string) (map[string]string, error) {
	out := map[string]string{}
	for _, f := range strings.Fields(s) {
		name, ip, ok := strings.Cut(f, "=")
		if !ok || name == "" || net.ParseIP(ip) == nil || net.ParseIP(ip).To4() == nil {
			return nil, fmt.Errorf("FAKEAWS_RECORDS: %q is not name=IPv4", f)
		}
		out[name] = ip
	}
	return out, nil
}

func or(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// newLogger writes each event to stderr and, if path is set, as one JSON
// line to that file (made world-readable: the test's checks read it).
func newLogger(path string) (func(string, map[string]any), error) {
	var mu sync.Mutex
	var f *os.File
	if path != "" {
		var err error
		if f, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644); err != nil {
			return nil, err
		}
	}
	return func(event string, fields map[string]any) {
		line := map[string]any{"t": time.Now().UTC().Format(time.RFC3339Nano), "event": event}
		for k, v := range fields {
			line[k] = v
		}
		b, _ := json.Marshal(line)
		mu.Lock()
		defer mu.Unlock()
		fmt.Fprintln(os.Stderr, string(b))
		if f != nil {
			_, _ = f.Write(append(b, '\n'))
		}
	}, nil
}
