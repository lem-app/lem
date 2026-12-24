// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// Whoever asks about a share gets the same answer: a guest at the door, a session that is let in, the
// engine before it proves one again, and the owner in the report.
func TestAShareHasOneAnswer(t *testing.T) {
	const unproven = "shr_01J00000000000000000000002"
	r := newRig(t)
	session := func(id string) Admission { return Admission{share: id, epoch: r.g.epoch} }
	is := func(what, id string, good bool) {
		t.Helper()
		a, err := r.g.Connection(conn(), id, "")
		if (err == nil) != good || err != nil && !errors.Is(err, errShare) {
			t.Errorf("%s: at the door: %v, want good %v", what, err, good)
		}
		if good && a != session(id) {
			t.Errorf("%s: let in as %+v", what, a)
		}
		if err := r.g.Holds(session(id)); (err == nil) != good || err != nil && !errors.Is(err, errShare) {
			t.Errorf("%s: a session: %v, want good %v", what, err, good)
		}
		if r.g.ShareGood(id) != good {
			t.Errorf("%s: ShareGood is %v", what, !good)
		}
		if ended := len(endedIn(r.report(200, id))) == 1; ended == good {
			t.Errorf("%s: reported as ended %v", what, ended)
		}
	}

	is("Lock never on", share, true)
	r.turnOn()
	is("Lock on, not proven", share, false)
	r.shared()
	is("Lock on, proven", share, true)
	is("Lock on, another proven", unproven, false)

	full, marker := filepath.Join(r.dir.Path(), markerFile+".tmp"), filepath.Join(r.dir.Path(), markerFile)
	if err := errors.Join(os.Mkdir(full, 0o700), os.Remove(marker)); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.want(r.g.Problem(), Unwritable, "a full disk")
	is("a disk that takes no write, proven", share, false)
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	is("the disk works again", share, true)

	r.now = r.now.Add(time.Hour - time.Millisecond)
	is("just before its end", share, true)
	r.now = r.now.Add(time.Millisecond)
	is("at its end", share, false)
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
	is("Lock off, past its end", share, true)
	is("Lock off, never proven", unproven, false)

	if err := r.dir.WriteFile(File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	is("a file that cannot be read", share, false)
}

// Whoever is the first to ask after the lock file went finds that out: a machine that had a lock and one that
// never had any both have no file.
func TestNoShareIsGoodOnceTheLockFileIsGone(t *testing.T) {
	for who, refused := range map[string]func(*rig) bool{
		"at the door": func(r *rig) bool { return errors.Is(r.guest(), errShare) },
		"a session": func(r *rig) bool {
			return errors.Is(r.g.Holds(Admission{share: share, epoch: r.g.epoch}), errShare)
		},
		"ShareGood":  func(r *rig) bool { return !r.g.ShareGood(share) },
		"the report": func(r *rig) bool { return len(endedIn(r.report(200, share))) == 1 },
	} {
		t.Run(who, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			r.shared()
			if err := os.Remove(filepath.Join(r.dir.Path(), File)); err != nil {
				t.Fatal(err)
			}
			if !refused(r) {
				t.Error("the share is good")
			}
		})
	}
}
