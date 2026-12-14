// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package httpx_test

import (
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/httpx"
)

func TestClientAddr(t *testing.T) {
	r, _ := http.NewRequest(http.MethodGet, "/", nil)
	r.RemoteAddr = "192.0.2.1:5555"
	r.Header.Set("X-Real-IP", "198.51.100.7")
	r.Header.Set("X-Forwarded-For", "198.51.100.8")
	if ip, key := httpx.ClientAddr(r, false); ip != "192.0.2.1" || key != "192.0.2.1" {
		t.Errorf("untrusted proxy header used: %s %s", ip, key)
	}
	if _, key := httpx.ClientAddr(r, true); key != "198.51.100.7" {
		t.Errorf("trusted X-Real-IP ignored: %s", key)
	}
	r.RemoteAddr = "[2001:db8:1:2:3:4:5:6]:443"
	if _, key := httpx.ClientAddr(r, false); key != "2001:db8:1:2::/64" {
		t.Errorf("IPv6 key %s", key)
	}
	r.RemoteAddr = "[::ffff:192.0.2.9]:1"
	if _, key := httpx.ClientAddr(r, false); key != "192.0.2.9" {
		t.Errorf("v4-mapped key %s", key)
	}
	if n := httpx.Network("2001:db8:1:2::9", 24, 48); n != "2001:db8:1::/48" {
		t.Errorf("network %s", n)
	}
	if n := httpx.Network("192.0.2.9", 24, 48); n != "192.0.2.0/24" {
		t.Errorf("network %s", n)
	}
}
