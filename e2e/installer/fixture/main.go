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

// Command lem-installer-fixture is the installer harness's helper
// (docker/installer-test.Dockerfile). It exists only in that image:
//
//	lem-installer-fixture enroll
//	    as the throwaway user: write a valid enrollment (a fresh device key,
//	    enrollment.json naming an unreachable control plane) into
//	    $XDG_STATE_HOME/lem, as `lem enroll` would leave it, so that
//	    `lem install` starts the engine (ADR-0005 §6.4 step 7). The engine
//	    then retries the control plane forever and stays active, which is
//	    what the health check of a machine that was not connected needs.
//	lem-installer-fixture serve -root DIR -addr ADDR -cert F -key F -log F
//	    an HTTPS static file server for install.sh's downloads (the
//	    container has no route out), logging every request. It is also the
//	    harness's control plane for enrollment (https://localhost:8443,
//	    /v1/enrollments...): every enrollment is approved at once by
//	    approver@lem-installer-test.invalid, and the device's decision is
//	    logged as "enroll decision accept|reject".
//	lem-installer-fixture gen-cert -dir DIR
//	    a test CA and a certificate for 127.0.0.1 signed by it.
package main

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: lem-installer-fixture enroll | serve ... | gen-cert ...")
		os.Exit(2)
	}
	if _, err := os.Stat("/etc/lem-installer-test"); err != nil {
		fmt.Fprintln(os.Stderr, "lem-installer-fixture: only inside the installer test image (/etc/lem-installer-test)")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "enroll":
		err = enroll()
	case "serve":
		err = serve(os.Args[2:])
	case "gen-cert":
		err = genCert(os.Args[2:])
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "lem-installer-fixture %s: %v\n", os.Args[1], err)
		os.Exit(1)
	}
}

const cpOrigin = "https://cp.lem-installer-test.invalid"

func enroll() error {
	path, err := devstate.DefaultPath()
	if err != nil {
		return err
	}
	dir, err := devstate.Open(path)
	if err != nil {
		return err
	}
	key, err := devstate.GenerateKey()
	if err != nil {
		return err
	}
	if err := dir.SaveKey(key); err != nil {
		return err
	}
	anchor, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		return err
	}
	return dir.SaveEnrollment(&devstate.Enrollment{
		CPOrigin:        cpOrigin,
		MachineID:       "m-installer-test",
		KeyVersion:      1,
		Owner:           devstate.Owner{Iss: cpOrigin, Sub: "u-installer-test", Ten: "t-installer-test"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
		ContinuityToken: protocol.EncodeBase64URL(token),
	})
}

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	root := fs.String("root", "", "the directory to serve")
	addr := fs.String("addr", "127.0.0.1:8443", "the address")
	cert := fs.String("cert", "", "certificate")
	key := fs.String("key", "", "key")
	logPath := fs.String("log", "", "the request log")
	plain := fs.String("http", "", "also serve the same files over plain HTTP here (the target of /redirect-http/)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	lf, err := os.OpenFile(*logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	l := log.New(lf, "", log.LstdFlags)
	files := http.FileServer(http.Dir(*root))
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme := "https"
		if r.TLS == nil {
			scheme = "http"
		}
		l.Printf("%s %s %s", r.Method, scheme, r.URL.Path)
		switch {
		case strings.HasPrefix(r.URL.Path, "/endless/"):
			// A body of unannounced size that never ends: no Content-Length,
			// chunked (S-1: a download must be bounded while it runs).
			// It stops at 256 MiB and logs how much the client took, so
			// a test sees whether the download was bounded while it ran.
			w.Header().Set("Content-Type", "application/octet-stream")
			buf := make([]byte, 64<<10)
			served := 0
			defer func() { l.Printf("endless %s served %d bytes", r.URL.Path, served) }()
			for served < 256<<20 {
				n, err := w.Write(buf)
				served += n
				if err != nil {
					return
				}
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
			}
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/enrollments"):
			enrollCP(w, r, l)
		case strings.HasPrefix(r.URL.Path, "/v1/"):
			// The rest of the control plane is not here: an enrolled
			// engine gets "unavailable" and retries, as it does while
			// the control plane is down.
			w.WriteHeader(http.StatusServiceUnavailable)
		case strings.HasPrefix(r.URL.Path, "/redirect-http/") && *plain != "":
			// An https→http redirect (S-2), to the same file over plain HTTP.
			http.Redirect(w, r, "http://"+*plain+strings.TrimPrefix(r.URL.Path, "/redirect-http"), http.StatusFound)
		default:
			files.ServeHTTP(w, r)
		}
	})
	if *plain != "" {
		go func() {
			psrv := &http.Server{Addr: *plain, Handler: h, ReadHeaderTimeout: 10 * time.Second}
			l.Printf("plain http: %v", psrv.ListenAndServe())
		}()
	}
	srv := &http.Server{Addr: *addr, Handler: h, ReadHeaderTimeout: 10 * time.Second}
	return srv.ListenAndServeTLS(*cert, *key)
}

// harnessCP is the control plane origin the harness enrols to (the
// certificate names localhost).
const harnessCP = "https://localhost:8443"

// enrollCP answers the engine's enrollment requests (ADR-0002 §6) as a
// control plane would once a person approved the code: start, the
// exchange (approved at once), and the confirm, whose decision it logs.
func enrollCP(w http.ResponseWriter, r *http.Request, l *log.Logger) {
	reply := func(code int, v any) {
		b, err := wire.Encode(wire.ChanHTTP, v)
		if err != nil {
			l.Printf("enroll encode: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = w.Write(b)
	}
	switch r.URL.Path {
	case "/v1/enrollments":
		l.Printf("enroll start")
		reply(http.StatusCreated, wire.EnrollmentStartResponse{
			EnrollmentID: "enr_installer_test", DeviceCode: protocol.EncodeBase64URL(make([]byte, 32)),
			UserCode: "BCDFGHJK", VerificationURI: harnessCP + "/enroll",
			EnrollChallenge: protocol.EncodeBase64URL(make([]byte, 32)), ExpiresIn: 600, Interval: 1,
		})
	case "/v1/enrollments/exchange":
		reply(http.StatusOK, wire.EnrollmentExchangeResponse{
			EnrollmentID: "enr_installer_test",
			Approver:     wire.Approver{Name: "Approver", Email: "approver@lem-installer-test.invalid", EmailVerified: true, Issuer: "https://idp.lem-installer-test.invalid"},
			Tenant:       wire.Tenant{ID: "t-installer-test", Name: "Installer test"}, OwnerUserID: "u-installer-test",
		})
	case "/v1/enrollments/confirm":
		var req struct {
			Decision string `json:"decision"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			l.Printf("enroll confirm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		l.Printf("enroll decision %s", req.Decision)
		if req.Decision != protocol.DecisionAccept {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		anchor, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		reply(http.StatusOK, wire.EnrollmentConfirmResponse{
			MachineID: "m-installer-test-enrolled", KeyVersion: 1,
			Owner:           wire.Principal{Iss: harnessCP, Sub: "u-installer-test", Ten: "t-installer-test"},
			ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
			PermitAnchors:   []wire.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
		})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func genCert(args []string) error {
	fs := flag.NewFlagSet("gen-cert", flag.ContinueOnError)
	dir := fs.String("dir", "", "output directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	now := time.Now().Add(-time.Hour)
	ca := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Lem installer test CA (TEST ONLY)"},
		NotBefore: now, NotAfter: now.Add(10 * 365 * 24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	// The leaf lives under a year: macOS's trust evaluation (which Go's
	// crypto/x509 uses on darwin, for lem update in the macOS jobs) refuses
	// a TLS server certificate valid for more than 825 days.
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "127.0.0.1"},
		NotBefore: now, NotAfter: now.Add(365 * 24 * time.Hour),
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}, DNSNames: []string{"localhost"},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return err
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return err
	}
	for name, blk := range map[string]*pem.Block{
		"ca.crt":     {Type: "CERTIFICATE", Bytes: caDER},
		"server.crt": {Type: "CERTIFICATE", Bytes: leafDER},
		"server.key": {Type: "EC PRIVATE KEY", Bytes: leafKeyDER},
	} {
		if err := os.WriteFile(filepath.Join(*dir, name), pem.EncodeToMemory(blk), 0o644); err != nil {
			return err
		}
	}
	return nil
}
