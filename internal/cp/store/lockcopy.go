// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol/lock"
)

var (
	ErrLockFork = errors.New("store: the copy of this lock has another statement in that place")
	ErrLockFull = errors.New("store: the copy of this lock has no room for more")
)

// MaxLockCopy is how many bytes are kept of one lock. The machines keep the rest themselves.
const MaxLockCopy = 4 << 20

// LockTurnWait is how long a part waits for the others of its account. The machine's session reads nothing
// meanwhile, so with the check of the part itself it stays below the 5 s in which a session answers a ping.
const LockTurnWait = 3 * time.Second

// LockPart is what a machine hands over of the lock it is on, each signed statement as it holds it,
// and the head it is at after them. First and Genesis may be left out once the copy has them.
type LockPart struct {
	LockID  [32]byte
	Genesis []byte
	First   []byte
	Changes [][]byte
	Head    [32]byte
}

func (p LockPart) size() int {
	n := len(p.Genesis) + len(p.First)
	for _, c := range p.Changes {
		n += len(c)
	}
	return n
}

// LockPoint is where the copy of a lock ends, zero where there is none, and whether it has the state
// it was asked about.
type LockPoint struct {
	Seq  int
	Head [32]byte
	Has  bool
}

type LockStatement struct {
	Seq     int
	Genesis []byte
	Signed  []byte
	Head    [32]byte
}

type lockStatement struct {
	raw    []byte
	signed lock.Signed
	head   [32]byte
	locked bool
}

// Statements are by sequence number, less one.
type lockCopy struct {
	genesis    []byte
	statements []lockStatement
}

// Set by tests only. lockRace runs between AddLockPart's check and its write.
var (
	lockRace     func()
	lockTurnWait = LockTurnWait
)

// turns lets one at a time through for each key.
type turns struct{ taken sync.Map }

func (t *turns) take(ctx context.Context, key string) (done func(), err error) {
	mine := make(chan struct{})
	for {
		theirs, busy := t.taken.LoadOrStore(key, mine)
		if !busy {
			return func() {
				t.taken.Delete(key)
				close(mine)
			}, nil
		}
		select {
		case <-theirs.(chan struct{}):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// AddLockPart keeps what the copy lacks, all or none, and records how far the machine has got. A
// refusal of the statements themselves is a lock.Refusal; ErrNotFound is a machine that is not active.
// An account's parts take turns: two that were checked side by side would have the later one check the
// whole lock again.
func (d *DB) AddLockPart(ctx context.Context, machineID, rpID string, p LockPart) error {
	if p.size() > MaxLockCopy {
		return ErrLockFull
	}
	return d.inLockTurn(ctx, machineID, func(owner string) error { return d.addLockPart(ctx, owner, machineID, rpID, p) })
}

func (d *DB) inLockTurn(ctx context.Context, machineID string, add func(owner string) error) error {
	m, err := d.MachineByID(ctx, machineID)
	if err != nil {
		return err
	}
	wait, cancel := context.WithTimeout(ctx, lockTurnWait)
	defer cancel()
	done, err := d.lockTurns.take(wait, m.OwnerUserID)
	if err != nil {
		return fmt.Errorf("store: a lock's part behind others of its account: %w", err)
	}
	defer done()
	for {
		err := add(m.OwnerUserID)
		// The copy was deleted meanwhile, so this one is judged again.
		if !errors.Is(err, ErrConflict) {
			return err
		}
	}
}

func (d *DB) addLockPart(ctx context.Context, owner, machineID, rpID string, p LockPart) error {
	// Verified before the write lock is taken: a long chain has over a thousand signatures.
	have, err := readLockCopy(ctx, d.db, owner, p.LockID)
	if err != nil {
		return err
	}
	next, seq, state, err := have.with(owner, rpID, p)
	if err != nil {
		return err
	}
	if lockRace != nil {
		lockRace()
	}
	return d.tx(ctx, func(tx *sql.Tx) error {
		if err := have.stillNewest(ctx, tx, owner, p.LockID); err != nil {
			return err
		}
		for i := len(have.statements); i < len(next.statements); i++ {
			s := next.statements[i]
			var genesis []byte
			if i == 0 {
				genesis = next.genesis
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO lock_statements (owner_user_id, lock_id, seq, genesis, signed, head, locked)
				VALUES (?, ?, ?, ?, ?, ?, ?)`, owner, p.LockID[:], i+1, genesis, s.raw, s.head[:], s.locked); err != nil {
				return err
			}
		}
		if len(next.statements) > len(have.statements) {
			if err := rejudgeRoster(ctx, tx, owner, p.LockID, state); err != nil {
				return err
			}
		}
		if err := standOnLock(ctx, tx, machineID, p.LockID, seq); err != nil {
			return err
		}
		return dropUnusedLocks(ctx, tx, owner)
	})
}

func standOnLock(ctx context.Context, tx *sql.Tx, machineID string, lockID [32]byte, seq int) error {
	res, err := tx.ExecContext(ctx, `INSERT INTO lock_machines (machine_id, owner_user_id, lock_id, seq)
		SELECT id, owner_user_id, ?, ? FROM machines WHERE id = ? AND status = 'active'
		ON CONFLICT (machine_id) DO UPDATE SET lock_id = excluded.lock_id, seq = excluded.seq`,
		lockID[:], seq, machineID)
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
}

// StandOnLock records where a machine with Lock on says it is, if the copy has that state. On another
// lock than before, it holds the copy of the one before no longer.
func (d *DB) StandOnLock(ctx context.Context, machineID string, lockID [32]byte, seq int, head [32]byte) (LockPoint, error) {
	var at LockPoint
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var owner string
		err := tx.QueryRowContext(ctx, `SELECT owner_user_id FROM machines WHERE id = ? AND status = 'active'`, machineID).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if at, err = lockPoint(ctx, tx, machineID, lockID, seq, head); err != nil {
			return err
		}
		if at.Has {
			err = standOnLock(ctx, tx, machineID, lockID, seq)
		} else {
			_, err = tx.ExecContext(ctx, `DELETE FROM lock_machines WHERE machine_id = ? AND lock_id <> ?`, machineID, lockID[:])
		}
		if err != nil {
			return err
		}
		return dropUnusedLocks(ctx, tx, owner)
	})
	return at, err
}

// LockPoint compares and records nothing.
func (d *DB) LockPoint(ctx context.Context, machineID string, lockID [32]byte, seq int, head [32]byte) (LockPoint, error) {
	return lockPoint(ctx, d.db, machineID, lockID, seq, head)
}

func lockPoint(ctx context.Context, q queryer, machineID string, lockID [32]byte, seq int, head [32]byte) (LockPoint, error) {
	var at LockPoint
	var newest []byte
	err := q.QueryRowContext(ctx, `SELECT s.seq, s.head, EXISTS (SELECT 1 FROM lock_statements WHERE owner_user_id = m.owner_user_id
			AND lock_id = ?1 AND seq = ?2 AND head = ?3)
		FROM machines m JOIN lock_statements s ON s.owner_user_id = m.owner_user_id AND s.lock_id = ?1
		WHERE m.id = ?4 AND m.status = 'active' ORDER BY s.seq DESC LIMIT 1`, lockID[:], seq, head[:], machineID).Scan(&at.Seq, &newest, &at.Has)
	if errors.Is(err, sql.ErrNoRows) {
		return LockPoint{}, nil
	}
	copy(at.Head[:], newest)
	return at, err
}

// LockAfter is what the copy has of a lock of the machine's owner after a sequence number.
func (d *DB) LockAfter(ctx context.Context, machineID string, lockID [32]byte, seq int) ([]LockStatement, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT s.seq, s.genesis, s.signed, s.head
		FROM machines m JOIN lock_statements s ON s.owner_user_id = m.owner_user_id AND s.lock_id = ?
		WHERE m.id = ? AND m.status = 'active' AND s.seq > ? ORDER BY s.seq`, lockID[:], machineID, seq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LockStatement
	for rows.Next() {
		var s LockStatement
		var head []byte
		if err := rows.Scan(&s.Seq, &s.Genesis, &s.Signed, &head); err != nil {
			return nil, err
		}
		copy(s.Head[:], head)
		out = append(out, s)
	}
	return out, rows.Err()
}

// LeaveLock is for a machine whose lock is off, or that has none.
func (d *DB) LeaveLock(ctx context.Context, machineID string) error {
	return d.tx(ctx, func(tx *sql.Tx) error { return dropLockMachine(ctx, tx, machineID) })
}

func dropLockMachine(ctx context.Context, tx *sql.Tx, machineID string) error {
	var owner string
	err := tx.QueryRowContext(ctx, `DELETE FROM lock_machines WHERE machine_id = ? RETURNING owner_user_id`, machineID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return dropUnusedLocks(ctx, tx, owner)
}

// A lock is kept while a machine is on it that has not taken the statement that turns it off.
func dropUnusedLocks(ctx context.Context, tx *sql.Tx, owner string) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM lock_statements WHERE owner_user_id = ?1 AND lock_id NOT IN
		(SELECT m.lock_id FROM lock_machines m JOIN lock_statements s USING (owner_user_id, lock_id, seq)
			WHERE m.owner_user_id = ?1 AND s.locked = 1)`, owner)
	return err
}

func readLockCopy(ctx context.Context, q rowsQueryer, owner string, lockID [32]byte) (lockCopy, error) {
	rows, err := q.QueryContext(ctx, `SELECT genesis, signed, head, locked FROM lock_statements
		WHERE owner_user_id = ? AND lock_id = ? ORDER BY seq`, owner, lockID[:])
	if err != nil {
		return lockCopy{}, err
	}
	defer rows.Close()
	var c lockCopy
	for rows.Next() {
		var s lockStatement
		var genesis, head []byte
		if err := rows.Scan(&genesis, &s.raw, &head, &s.locked); err != nil {
			return lockCopy{}, err
		}
		if genesis != nil {
			c.genesis = genesis
		}
		copy(s.head[:], head)
		if s.signed, err = lock.DecodeSigned(s.raw); err != nil {
			return lockCopy{}, err
		}
		c.statements = append(c.statements, s)
	}
	return c, rows.Err()
}

func (c lockCopy) stillNewest(ctx context.Context, tx *sql.Tx, owner string, lockID [32]byte) error {
	var head []byte
	err := tx.QueryRowContext(ctx, `SELECT head FROM lock_statements WHERE owner_user_id = ? AND lock_id = ?
		ORDER BY seq DESC LIMIT 1`, owner, lockID[:]).Scan(&head)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var was []byte
	if n := len(c.statements); n > 0 {
		was = c.statements[n-1].head[:]
	}
	if !bytes.Equal(head, was) {
		return ErrConflict
	}
	return nil
}

func (c lockCopy) size() int {
	n := len(c.genesis)
	for _, s := range c.statements {
		n += len(s.raw)
	}
	return n
}

// with is the copy with what p adds, verified from its first statement on, and the sequence number of
// the state p ends at. state is the copy's newest where p adds something.
func (c lockCopy) with(owner, rpID string, p LockPart) (next lockCopy, seq int, state lock.State, err error) {
	next = lockCopy{genesis: c.genesis, statements: slices.Clone(c.statements)}
	if p.First == nil && len(c.statements) == 0 {
		return lockCopy{}, 0, lock.State{}, lock.ErrNoState
	}
	if p.First != nil {
		signed, err := lock.DecodeSigned(p.First)
		if err != nil {
			return lockCopy{}, 0, lock.State{}, err
		}
		if len(c.statements) == 0 {
			next.genesis, next.statements = p.Genesis, []lockStatement{{raw: p.First, signed: signed, locked: true}}
		} else if !bytes.Equal(signed.Statement, c.statements[0].signed.Statement) {
			return lockCopy{}, 0, lock.State{}, ErrLockFork
		}
	}
	for _, raw := range p.Changes {
		signed, err := lock.DecodeSigned(raw)
		if err != nil {
			return lockCopy{}, 0, lock.State{}, err
		}
		change, err := changeOf(signed)
		if err != nil {
			return lockCopy{}, 0, lock.State{}, err
		}
		n := len(next.statements)
		if seq := int(change.Seq); seq <= n {
			if !bytes.Equal(signed.Statement, next.statements[seq-1].signed.Statement) {
				return lockCopy{}, 0, lock.State{}, ErrLockFork
			}
			continue
		}
		next.statements[n-1].head = change.Prev
		next.statements = append(next.statements, lockStatement{raw: raw, signed: signed, locked: change.Locked})
	}
	n := len(next.statements)
	if n == len(c.statements) {
		i := slices.IndexFunc(c.statements, func(s lockStatement) bool { return s.head == p.Head })
		if i < 0 {
			return lockCopy{}, 0, lock.State{}, lock.ErrHead
		}
		return c, i + 1, lock.State{}, nil
	}
	if next.size() > MaxLockCopy {
		return lockCopy{}, 0, lock.State{}, ErrLockFull
	}
	next.statements[n-1].head = p.Head
	state, err = next.verify(owner, rpID, p.LockID)
	return next, n, state, err
}

func (c lockCopy) verify(owner, rpID string, lockID [32]byte) (lock.State, error) {
	run := make([]lock.Signed, 0, len(c.statements)-1)
	for _, s := range c.statements[1:] {
		run = append(run, s.signed)
	}
	state, err := lock.Start(lockID, c.statements[0].signed, c.genesis, run, c.statements[len(c.statements)-1].head)
	if err != nil {
		return lock.State{}, err
	}
	switch t := state.Trust(); {
	case t.AccountID != owner:
		return lock.State{}, lock.ErrOtherAccount
	case t.RPID != rpID:
		return lock.State{}, lock.ErrRPID
	}
	return state, nil
}

func changeOf(s lock.Signed) (lock.Change, error) {
	if both, err := lock.DecodeChangeWithPass(s.Statement); err == nil {
		return both.Change, nil
	}
	return lock.DecodeChange(s.Statement)
}
