// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// failReadOnce has the next read of the lock file fail, as with no descriptor left.
func failReadOnce(t *testing.T) {
	t.Cleanup(func() { unread = nil })
	unread = func() error {
		unread = nil
		return syscall.EMFILE
	}
}

// lem lock off has its turn while a writer waits, and then the writer cannot read what is there. It
// writes nothing: what it has in memory is the lock that was just taken off.
func TestAWriterThatCannotReadWritesNothing(t *testing.T) {
	for what, write := range map[string]func(r *rig, raise lock.Signed, end int64) error{
		"shorten": func(r *rig, _ lock.Signed, end int64) error { return r.g.Shorten(share, end-1) },
		"share":   func(r *rig, _ lock.Signed, end int64) error { return r.g.Shared(share, end, r.g.epoch) },
		"take": func(r *rig, raise lock.Signed, _ int64) error {
			if got := r.g.Take(locktest.Take(r.lock.Head(), raise)); got != "" {
				return errors.New(got)
			}
			return nil
		},
		"start": func(r *rig, _ lock.Signed, _ int64) error { return r.start(r.newLock()) },
	} {
		t.Run(what, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			end := r.now.Add(time.Hour).UnixMilli()
			if err := r.g.Shared(share, end, r.g.epoch); err != nil {
				t.Fatal(err)
			}
			raise := r.lock.Change(r.passkey, locktest.NewEpoch)
			r.g.beforeTurn = func() {
				r.g.beforeTurn = nil
				if err := Forget(r.dir); err != nil {
					t.Fatal(err)
				}
				failReadOnce(t)
			}
			err := write(r, raise, end)
			if unread != nil {
				t.Fatal("the file was not read again")
			}
			if err == nil {
				t.Error("it says that it wrote")
			}
			if r.open(); !r.g.Off() {
				t.Errorf("the lock that lem lock off took off is back (%v)", err)
			}
		})
	}
}

// Of a file it could not read lem lock off would keep nothing, and the lock it took off could start again.
func TestUnlockThatCannotReadChangesNothing(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	id := protocol.EncodeBase64URL(r.lock.ID[:])
	failReadOnce(t)
	if err := Forget(r.dir); err == nil {
		t.Error("it says that Lock is off")
	}
	if r.open(); r.g.Off() || r.g.Problem() != nil {
		t.Fatalf("the lock is not as it was: %v", r.g.Problem())
	}
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	if r.open(); !r.g.Off() || !slices.Contains(r.g.content.Ended, id) {
		t.Errorf("once it can read, the lock is not off for good: %v", r.g.content.Ended)
	}
}
