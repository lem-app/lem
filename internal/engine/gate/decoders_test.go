// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// The gate reads a Change by trying both kinds, and internal/protocol/lock by its tag. They take the same
// ones. Of a Change with a broken pass the gate says that it is of another kind, and lock what is wrong with
// it. Only the machine's log and lem lock status show which, and only for a file somebody sealed again.
func TestKnownAccidentABrokenPassMakesAChangeAnotherKind(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	whole := r.lock.NextWithPass(r.passkey, locktest.NewBrowser(), r.now, time.Hour, locktest.NewEpoch)
	if _, err := changed(whole); err != nil {
		t.Fatal(err)
	}
	broken := r.passkey.Sign(whole.Statement[:len(whole.Statement)-1])
	if _, err := changed(broken); !errors.Is(err, lock.ErrKind) {
		t.Errorf("the gate: %v", err)
	}
	if _, err := r.lock.State.Apply(broken); !errors.Is(err, lock.ErrEncoding) {
		t.Errorf("lock: %v", err)
	}
	r.take(r.lock, refusedBad, broken)

	c := r.g.content
	chain := *c.Chain
	chain.Changes = append(slices.Clone(chain.Changes), locktest.Text(broken))
	c.Chain = &chain
	if err := write(r.dir, c); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.want(r.g.Problem(), Unreadable, "the file")
	if err := r.g.Problem(); !strings.HasSuffix(err.Error(), lock.ErrKind.Error()) {
		t.Errorf("the machine's log: %v", err)
	}
	if _, err := Inspect(r.dir, account); !errors.Is(err, lock.ErrKind) {
		t.Errorf("lem lock status: %v", err)
	}
}
