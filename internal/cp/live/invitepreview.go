// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"net/http"
	"strings"

	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A message app fetches a pasted link from its own servers, without cookies and
// as often as it likes. The link's secret stays in its fragment, which no server
// ever sees; the share's ID beside it in the path names only this sentence.
const (
	// Past it an address gets the generic page: a preview costs a database read.
	PreviewsPerAddr = 60
	previewKeys     = 10000
	// Long enough for a real name, short enough for one line in a chat.
	previewSharerBytes = 64
	previewThingBytes  = 80
)

// InvitationPreview is the sentence a link's page carries for the share id, or ""
// for the generic page. Ended, accepted, expired, unknown and refused all give
// "", so the page tells no one whether an id was ever an invitation. It only
// reads: accepting stays the signed-in POST.
func (h *Hub) InvitationPreview(r *http.Request, id string) string {
	if !h.sharing() || !protocol.ValidShareID(id) {
		return ""
	}
	_, key := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	if ok, _ := h.previews.AllowBounded(key, h.now(), previewKeys); !ok {
		return ""
	}
	ctx := r.Context()
	s, err := h.db.ShareByID(ctx, id)
	if err != nil || s.State != store.ShareInvited || !h.now().Before(s.InviteExpiresAt) {
		return ""
	}
	// An invitation sent to an email address previews as a link invitation does, by
	// the maintainer's choice: whoever holds the link's path sees the two names even
	// when the invitation is for someone else, and nothing more; accepting it still
	// takes that address's account.
	if s.ResourceKind == store.KindApp && !h.appSharing() {
		return ""
	}
	owner, err := h.db.UserByID(ctx, s.OwnerUserID)
	if err != nil || !owner.Active() {
		return ""
	}
	return previewSharer(owner) + " is sharing " + h.previewThing(r, s) + " with you on Lem"
}

// The display name only: User.Name falls back to the email address, which a
// preview never carries, and a display name that looks like one is not used.
func previewSharer(u store.User) string {
	n := strings.TrimSpace(wire.SanitizeText(u.DisplayName, previewSharerBytes))
	if n == "" || strings.Contains(n, "@") {
		return "Someone"
	}
	return n
}

// The resource's label as the machine's inventory reports it and the control
// plane already holds it: a terminal's is the name it was created or renamed
// with, never its title, which the control plane does not keep; an app's may be
// the name the engine suggested from the app's own page title or process when it
// was found, so it is text from the app, not always from the owner.
func (h *Hub) previewThing(r *http.Request, s store.Share) string {
	generic := "a terminal"
	if s.ResourceKind == store.KindApp {
		generic = "an app"
	}
	items, err := h.inventoryItems(r.Context(), s.MachineID)
	if err != nil {
		return generic
	}
	for _, it := range items {
		if it.Ref.ID == s.ResourceID && it.Ref.Kind == s.ResourceKind {
			if n := strings.TrimSpace(wire.SanitizeText(it.Label, previewThingBytes)); n != "" {
				return n
			}
			break
		}
	}
	return generic
}
