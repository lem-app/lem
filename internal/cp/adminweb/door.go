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

// Package adminweb is the operator's read-only admin dashboard (ADR-0012,
// docs/design/admin.md): a front door (LoopbackDoor), the pages' JSON API
// and the UI's files (Handler), and the Unix-socket listener they are
// served on (Serve). The handler reads through Source, a read-only store
// handle, and records each view through ViewRecorder, which can record
// nothing but an admin.viewed event; it holds nothing that can change
// state.
package adminweb

import (
	"crypto/subtle"
	"net/http"
	"regexp"
	"strings"
)

// HeaderAdmin is the header every API request carries (ADR-0012 §2.3):
// the access token lem-control wrote beside the socket at its start
// (WriteToken). A page of another origin cannot send it without a CORS
// preflight, which the door refuses; a program on the operator's computer
// that can reach the forwarded port cannot read the token, which only the
// lem-admin group on the server can.
const HeaderAdmin = "Lem-Admin"

// APIPrefix is where the API is served; UIPrefix the pages.
const (
	UIPrefix  = "/admin/"
	APIPrefix = "/admin/api/"
)

// loopbackHost is a loopback literal, with any port: what a browser sends
// as Host through `ssh -L` to 127.0.0.1, localhost or [::1]. A name that
// resolves to loopback (DNS rebinding) is never one of these.
var loopbackHost = regexp.MustCompile(`^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$`)

// csp is the pages' policy: their own scripts, styles, fonts and API only,
// no frame of them, no form, no base, no other origin.
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
	"connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// SecurityHeaders sets the headers every admin response carries.
func SecurityHeaders(h http.Header) {
	h.Set("Content-Security-Policy", csp)
	h.Set("X-Frame-Options", "DENY")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Permissions-Policy", "accelerometer=(), camera=(), clipboard-read=(), geolocation=(), gyroscope=(), hid=(), "+
		"magnetometer=(), microphone=(), payment=(), serial=(), usb=()")
	if h.Get("Cache-Control") == "" {
		h.Set("Cache-Control", "no-store")
	}
}

// LoopbackDoor is the front door for the SSH-forwarded socket (ADR-0012
// §2.3). Before anything is read or audited it refuses, in order:
//
//  1. a Host that is not a loopback literal (DNS rebinding): 421;
//  2. Sec-Fetch-Site other than same-origin or none (absent is allowed):
//     cross-site, and same-site (another port of localhost): 403;
//  3. an Origin other than http://<Host>, when one is sent: 403;
//  4. any method but GET and HEAD, OPTIONS included (no CORS, ever): 405;
//  5. an API request without exactly one Lem-Admin header equal to
//     token (compared in constant time; an empty token admits none): 401
//     "token", which sends the pages back to their token prompt.
//
// A refused request reaches no handler: nothing is read or recorded.
// A later door for its own origin (admin.lem.gg) replaces this one around
// the same handler (ADR-0012 §7).
func LoopbackDoor(next http.Handler, token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		SecurityHeaders(w.Header())
		switch {
		case !loopbackHost.MatchString(r.Host):
			refuse(w, http.StatusMisdirectedRequest, "misdirected")
		case !fetchSiteAllowed(r):
			refuse(w, http.StatusForbidden, "forbidden")
		case len(r.Header.Values("Origin")) > 1 ||
			r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "http://"+r.Host:
			refuse(w, http.StatusForbidden, "forbidden")
		case r.Method != http.MethodGet && r.Method != http.MethodHead:
			w.Header().Set("Allow", "GET, HEAD")
			refuse(w, http.StatusMethodNotAllowed, "method_not_allowed")
		case strings.HasPrefix(r.URL.Path, APIPrefix) && !tokenOK(r, token):
			refuse(w, http.StatusUnauthorized, "token")
		default:
			next.ServeHTTP(w, r)
		}
	})
}

func tokenOK(r *http.Request, token string) bool {
	vs := r.Header.Values(HeaderAdmin)
	return token != "" && len(vs) == 1 && subtle.ConstantTimeCompare([]byte(vs[0]), []byte(token)) == 1
}

func fetchSiteAllowed(r *http.Request) bool {
	vs := r.Header.Values("Sec-Fetch-Site")
	if len(vs) == 0 {
		return true
	}
	return len(vs) == 1 && (vs[0] == "same-origin" || vs[0] == "none")
}

// refuse answers with the API's error body, and a sentence for a person
// who opened the page at the wrong address.
func refuse(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":"` + code + `","detail":"open the admin dashboard at http://127.0.0.1:<port>/admin/ through its SSH tunnel"}` + "\n"))
}
