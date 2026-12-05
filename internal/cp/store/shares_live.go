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

package store

import (
	"context"
	"database/sql"
	"time"
)

// The hub's sharing sweep (internal/cp/live) ends what a change elsewhere
// left standing: an account disabled by the operator (lem-control admin),
// a machine removed. Each is one transaction of compare-and-set
// transitions with their audit events, as every other share transition,
// and returns the shares it changed so that the hub closes their
// connections and revokes their grants on the engines.

// EndSharesOfDisabledOwners ends every pending and active share whose
// owner is not active, as owner_disabled (ADR-0010 §8.4, §6.5: the
// owner's grants are revoked on the engines; every end is final, so
// enabling the owner again restores none).
func (d *DB) EndSharesOfDisabledOwners(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := endChange(s, EndOwnerDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('invited', 'accepted', 'active')
		AND owner_user_id IN (SELECT id FROM users WHERE status <> 'active') ORDER BY id`)
}

// RevokeSharesOfDisabledGrantees is RevokeSharesOfGrantee for every
// grantee who is not active: active shares revoked with their grants
// pending revocation, accepted ones cancelled, as grantee_disabled.
func (d *DB) RevokeSharesOfDisabledGrantees(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := revokeChange(s, "", EndGranteeDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('accepted', 'active')
		AND grantee_user_id IN (SELECT id FROM users WHERE status <> 'active') ORDER BY id`)
}

// EndSharesOfRemovedMachines ends every pending and active share on a
// machine that is not active (removed for good), as machine_removed: its
// engine never reconnects, so nothing is pending revocation.
func (d *DB) EndSharesOfRemovedMachines(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := endChange(s, EndMachineRemoved)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('invited', 'accepted', 'active')
		AND machine_id IN (SELECT id FROM machines WHERE status <> 'active') ORDER BY id`)
}

// LookupInvitation returns the invitation id as the invitee user may read
// it, changing nothing: the same proof as Accept (the link's tokenHash, or
// an invitation bound to the user's verifiedEmail), and the same refusals:
// ErrNotFound, ErrInvitationMismatch, ErrConflict (not invited any more,
// or past its expiry).
func (d *DB) LookupInvitation(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string, now time.Time) (Share, error) {
	if user == "" {
		return Share{}, ErrNotFound
	}
	var out Share
	err := d.tx(ctx, func(tx *sql.Tx) error {
		s, err := shareByID(ctx, tx, id)
		if err != nil {
			return err
		}
		if tokenHash != nil {
			ok, err := tokenMatches(ctx, tx, id, tokenHash)
			if err != nil {
				return err
			}
			if !ok {
				return ErrNotFound
			}
		}
		if err := invitationProof(s, tokenHash != nil, user, verifiedEmail); err != nil {
			return err
		}
		if s.State != ShareInvited || !now.Before(s.InviteExpiresAt) {
			return ErrConflict
		}
		out = s
		return nil
	})
	if err != nil {
		return Share{}, err
	}
	return out, nil
}
