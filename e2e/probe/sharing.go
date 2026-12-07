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

package probe

import (
	"net/http"
	"net/url"
	"regexp"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// The sharing API (docs/design/sharing-api.md), as the dashboard calls it:
// each call returns the status and, for an error, the problem code.

// Share roles (ADR-0010 §2): "Can view" and "Can type"; an app's "Can use"
// (ADR-0013 §4).
const (
	RoleViewer  = "terminal.viewer"
	RoleTypist  = "terminal.typist"
	RoleAppUser = "app.user"
)

// Repin is POST /v1/shares/{id}/repin, the owner's Continue sharing of a
// held app share (ADR-0013 §5.2).
func (b *Browser) Repin(id string) (int, string, wire.ShareView) {
	b.T.Helper()
	var out wire.ShareResponse
	st, code := b.API(http.MethodPost, "/v1/shares/"+url.PathEscape(id)+"/repin", nil, "share.response", &out)
	return st, code, out.Share
}

// Invite is POST /v1/shares.
func (b *Browser) Invite(req wire.ShareCreateRequest) (int, string, wire.ShareCreateResponse) {
	b.T.Helper()
	var out wire.ShareCreateResponse
	st, code := b.API(http.MethodPost, "/v1/shares", &req, "share.create.response", &out)
	return st, code, out
}

// Invitation is POST /v1/invitations/{what} (lookup, accept, decline).
func (b *Browser) Invitation(what string, req wire.InvitationRequest) (int, string, wire.ShareView) {
	b.T.Helper()
	var out wire.ShareResponse
	want := "share.response"
	if what == "decline" {
		want = ""
	}
	st, code := b.API(http.MethodPost, "/v1/invitations/"+what, &req, want, &out)
	return st, code, out.Share
}

// Confirm is POST /v1/shares/{id}/confirm.
func (b *Browser) Confirm(id string, terms wire.ShareConfirmRequest) (int, string, wire.ShareView) {
	b.T.Helper()
	var out wire.ShareResponse
	st, code := b.API(http.MethodPost, "/v1/shares/"+url.PathEscape(id)+"/confirm", &terms, "share.response", &out)
	return st, code, out.Share
}

// Terms is the confirm body for s as the owner's list showed it.
func Terms(s wire.ShareView) wire.ShareConfirmRequest {
	return wire.ShareConfirmRequest{GranteeID: s.GranteeID, Role: s.Role, Lifetime: s.Lifetime}
}

// EndShare is POST /v1/shares/{id}/revoke (the owner) or leave (the
// grantee); with "dismiss", the owner's dismiss of a share's notice.
func (b *Browser) EndShare(id, how string) (int, string) {
	b.T.Helper()
	return b.API(http.MethodPost, "/v1/shares/"+url.PathEscape(id)+"/"+how, nil, "", nil)
}

// Shares is GET /v1/shares, the owner's sharing list.
func (b *Browser) Shares() []wire.ShareView {
	b.T.Helper()
	var out wire.ShareListResponse
	if st, code := b.API(http.MethodGet, "/v1/shares", nil, "share.list.response", &out); st != http.StatusOK {
		b.T.Fatalf("GET /v1/shares: %d %s", st, code)
	}
	return out.Shares
}

// Shared is GET /v1/shared, Shared with me.
func (b *Browser) Shared() []wire.ShareView {
	b.T.Helper()
	var out wire.SharedListResponse
	if st, code := b.API(http.MethodGet, "/v1/shared", nil, "shared.list.response", &out); st != http.StatusOK {
		b.T.Fatalf("GET /v1/shared: %d %s", st, code)
	}
	return out.Shares
}

// Presence is GET /v1/machines/{id}/presence (the owner's) or, with a
// share ID, GET /v1/shared/{id}/presence (the grantee's).
func (b *Browser) Presence(machineID, shareID string) (int, wire.PresenceResponse) {
	b.T.Helper()
	path := "/v1/machines/" + url.PathEscape(machineID) + "/presence"
	if shareID != "" {
		path = "/v1/shared/" + url.PathEscape(shareID) + "/presence"
	}
	var out wire.PresenceResponse
	st, _ := b.API(http.MethodGet, path, nil, "presence.response", &out)
	return st, out
}

// Find is the share with id in ss.
func Find(ss []wire.ShareView, id string) (wire.ShareView, bool) {
	for _, s := range ss {
		if s.ID == id {
			return s, true
		}
	}
	return wire.ShareView{}, false
}

// ansi matches the escape sequences a terminal's output carries (CSI, OSC,
// two-byte escapes), which a check on its text strips first.
var ansi = regexp.MustCompile(`\x1b(\[[0-9;?<=>!]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[()*+][0-9A-Za-z]|[@-Z\\-_])`)

// Plain is s without escape sequences.
func Plain(s string) string { return ansi.ReplaceAllString(s, "") }
