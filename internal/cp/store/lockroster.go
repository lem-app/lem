// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/lem-app/lem/internal/protocol/lock"
)

// LockRoster is the newest list of the machines in the owner's network for one lock, zero where there is none.
type LockRoster struct {
	Seq    uint32
	Head   [32]byte
	Signed []byte
	// The number of the statement whose state it was found good in. None between that one and the copy's
	// newest began an epoch.
	StateSeq int
	// It counts for nothing now, though its sequence does: a Change took away the origin it was signed at.
	Lapsed bool
}

// AddRoster keeps the roster that a machine on that lock has taken in the place of the one before. As with AddLockPart a
// refusal of the statement itself is a lock.Refusal, and ErrNotFound a machine that is not active. One that
// is there already is no refusal.
func (d *DB) AddRoster(ctx context.Context, machineID, rpID string, lockID [32]byte, raw []byte) error {
	signed, err := lock.DecodeSigned(raw)
	if err != nil {
		return err
	}
	return d.inLockTurn(ctx, machineID, func(owner string) error {
		return d.addRoster(ctx, owner, machineID, rpID, lockID, raw, signed)
	})
}

func (d *DB) addRoster(ctx context.Context, owner, machineID, rpID string, lockID [32]byte, raw []byte, signed lock.Signed) error {
	have, err := readLockCopy(ctx, d.db, owner, lockID)
	if err != nil {
		return err
	}
	if len(have.statements) == 0 {
		return lock.ErrNoState
	}
	state, err := have.verify(owner, rpID, lockID)
	if err != nil {
		return err
	}
	next, err := state.VerifyRoster(signed)
	if err != nil {
		return err
	}
	head, err := next.Head()
	if err != nil {
		return err
	}
	if lockRace != nil {
		lockRace()
	}
	return d.tx(ctx, func(tx *sql.Tx) error {
		if err := have.stillNewest(ctx, tx, owner, lockID); err != nil {
			return err
		}
		held, err := lockRoster(ctx, tx, owner, lockID)
		if err != nil {
			return err
		}
		if held.Seq > 0 {
			before, err := held.List()
			if err != nil {
				return err
			}
			// The very same list, signed again, mends one that lapsed.
			if follows, err := next.Follows(before); err != nil || !follows && !held.Lapsed {
				return err
			}
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO lock_rosters (owner_user_id, lock_id, state_seq, seq, head, signed, lapsed)
			SELECT owner_user_id, ?, ?, ?, ?, ?, 0 FROM machines WHERE id = ? AND status = 'active'
			ON CONFLICT (owner_user_id, lock_id) DO UPDATE SET state_seq = excluded.state_seq, seq = excluded.seq,
				head = excluded.head, signed = excluded.signed, lapsed = 0`,
			lockID[:], len(have.statements), next.Seq, head[:], raw, machineID)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			if err == nil {
				err = ErrNotFound
			}
			return err
		}
		return nil
	})
}

func (r LockRoster) List() (lock.Roster, error) {
	signed, err := lock.DecodeSigned(r.Signed)
	if err != nil {
		return lock.Roster{}, err
	}
	return lock.DecodeRoster(signed.Statement)
}

// LockRoster is the copy's roster of a lock of the machine's owner.
func (d *DB) LockRoster(ctx context.Context, machineID string, lockID [32]byte) (LockRoster, error) {
	return scanLockRoster(d.db.QueryRowContext(ctx, `SELECT r.seq, r.head, r.signed, r.state_seq, r.lapsed
		FROM machines m JOIN lock_rosters r ON r.owner_user_id = m.owner_user_id AND r.lock_id = ?
		WHERE m.id = ? AND m.status = 'active'`, lockID[:], machineID))
}

func lockRoster(ctx context.Context, q queryer, owner string, lockID [32]byte) (LockRoster, error) {
	return scanLockRoster(q.QueryRowContext(ctx, `SELECT seq, head, signed, state_seq, lapsed FROM lock_rosters
		WHERE owner_user_id = ? AND lock_id = ?`, owner, lockID[:]))
}

func scanLockRoster(row rowScanner) (LockRoster, error) {
	var r LockRoster
	var head []byte
	err := row.Scan(&r.Seq, &head, &r.Signed, &r.StateSeq, &r.Lapsed)
	if errors.Is(err, sql.ErrNoRows) {
		return LockRoster{}, nil
	}
	copy(r.Head[:], head)
	return r, err
}

// rejudgeRoster is for a copy that has a new state. The roster goes with its epoch, sequence and all, as it
// does at the machines.
func rejudgeRoster(ctx context.Context, tx *sql.Tx, owner string, lockID [32]byte, state lock.State) error {
	held, err := lockRoster(ctx, tx, owner, lockID)
	if err != nil || held.Seq == 0 {
		return err
	}
	list, err := held.List()
	if err != nil {
		return err
	}
	if t := state.Trust(); !t.Locked || list.Epoch != t.Epoch {
		_, err = tx.ExecContext(ctx, `DELETE FROM lock_rosters WHERE owner_user_id = ? AND lock_id = ?`, owner, lockID[:])
		return err
	}
	signed, err := lock.DecodeSigned(held.Signed)
	if err != nil {
		return err
	}
	_, lapsed := state.VerifyRoster(signed)
	_, err = tx.ExecContext(ctx, `UPDATE lock_rosters SET lapsed = ? WHERE owner_user_id = ? AND lock_id = ?`, lapsed != nil, owner, lockID[:])
	return err
}
