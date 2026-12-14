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

// Every end is final: enabling the owner again restores none.
func (d *DB) EndSharesOfDisabledOwners(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := endChange(s, EndOwnerDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('invited', 'accepted', 'active')
		AND owner_user_id IN (SELECT id FROM users WHERE status <> 'active') ORDER BY id`)
}

func (d *DB) RevokeSharesOfDisabledGrantees(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := revokeChange(s, "", EndGranteeDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('accepted', 'active')
		AND grantee_user_id IN (SELECT id FROM users WHERE status <> 'active') ORDER BY id`)
}

// Its engine never reconnects, so nothing is pending revocation.
func (d *DB) EndSharesOfRemovedMachines(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := endChange(s, EndMachineRemoved)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('invited', 'accepted', 'active')
		AND machine_id IN (SELECT id FROM machines WHERE status <> 'active') ORDER BY id`)
}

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
