// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package config

import "testing"

// A platform's mark is for its own issuer only, whatever an operator names a provider.
func TestIssuerMark(t *testing.T) {
	for _, c := range []struct {
		iss  Issuer
		want string
	}{
		{Issuer{Slug: "github", Kind: KindGitHub, URL: GitHubIssuer}, "github"},
		{Issuer{Slug: "github", Kind: KindGitHub, URL: "https://ghe.example.test"}, ""},
		{Issuer{Slug: "google", Kind: KindOIDC, URL: GoogleIssuer}, "google"},
		{Issuer{Slug: "google", URL: GoogleIssuer}, "google"},
		{Issuer{Slug: "google", DisplayName: "Google", Kind: KindOIDC, URL: "https://idp.example.test"}, ""},
		{Issuer{Slug: "github", DisplayName: "GitHub", Kind: KindOIDC, URL: "https://idp.example.test"}, ""},
	} {
		if got := c.iss.Mark(); got != c.want {
			t.Errorf("%+v: mark %q, want %q", c.iss, got, c.want)
		}
	}
}
