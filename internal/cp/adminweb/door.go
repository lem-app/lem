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

// The handler holds nothing that can change state: it reads through Source and records only admin.viewed.
package adminweb

import (
	"crypto/subtle"
	"net/http"
	"regexp"
	"strings"
)

// A page of another origin cannot send it without a CORS preflight, which the door refuses;
// only the lem-admin group on the server can read the token.
const HeaderAdmin = "Lem-Admin"

const (
	UIPrefix  = "/admin/"
	APIPrefix = "/admin/api/"
)

// Literals only: a name that resolves to loopback (DNS rebinding) never matches.
var loopbackHost = regexp.MustCompile(`^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$`)

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
	"connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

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

// A refused request reaches no handler: nothing is read or recorded. Same-site is refused
// too (another port of localhost); no method but GET and HEAD, so no CORS, ever.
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

func refuse(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":"` + code + `","detail":"open the admin dashboard at http://127.0.0.1:<port>/admin/ through its SSH tunnel"}` + "\n"))
}
