// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	answersFile  = "testdata/answers.txt"
	answersCases = 5000
	// The suite walks these; all of them take minutes under -race.
	answersFirst = 500
	answersSteps = 12
)

var allAnswers = flag.Bool("all-answers", false, "TestAnswersAreAsRecorded makes every walk: do so for a change of the gate")

var printAnswers = flag.String("print-answers", "", "of TestAnswersAreAsRecorded: a seed prints what is done and answered there, to be compared with another tree's; all prints "+answersFile+" anew, for a change that is meant to answer otherwise")

// Everything the gate says after each step of a walk drawn from a seed: to the owner, to guests, to the
// sessions it let in, and in its report. One hash a seed, in answersFile, of what it said when that was
// last recorded.
func TestAnswersAreAsRecorded(t *testing.T) {
	if seed, err := strconv.ParseInt(*printAnswers, 10, 64); err == nil {
		fmt.Println(strings.Join(answersOf(t, seed), "\n"))
		return
	}
	n := answersFirst
	if *allAnswers || *printAnswers == "all" {
		n = answersCases
	}
	got := make([]string, n)
	t.Run("walks", func(t *testing.T) {
		const parts = 50
		for part := range parts {
			t.Run(strconv.Itoa(part), func(t *testing.T) {
				t.Parallel()
				for i := part; i < n; i += parts {
					sum := sha256.Sum256([]byte(strings.Join(answersOf(t, int64(i+1)), "\n")))
					got[i] = hex.EncodeToString(sum[:6])
				}
			})
		}
	})
	if t.Failed() {
		return
	}
	if *printAnswers == "all" {
		fmt.Println(strings.Join(got, "\n"))
		return
	}
	kept, err := os.ReadFile(answersFile)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Fields(string(kept))
	if len(want) != answersCases {
		t.Fatalf("%s has %d walks, and not %d", answersFile, len(want), answersCases)
	}
	var other []int
	for i := range got {
		if got[i] != want[i] {
			other = append(other, i+1)
		}
	}
	if len(other) > 0 {
		t.Errorf("the gate answers otherwise in %d of %d walks. See one with -args -print-answers=%d, here and on main.", len(other), len(got), other[0])
	}
}

type walk struct {
	*rig
	rnd   *rand.Rand
	locks []*seededLock
	in    []Admission
	// The shares revoked with Lock on: at which epoch, and when last.
	revoked map[string]revocation
	// The lock file as it was before it was damaged.
	whole []byte
}

type revocation struct {
	epoch uint32
	at    time.Time
}

func answersOf(t *testing.T, seed int64) []string {
	w := &walk{rig: newRig(t), rnd: rand.New(rand.NewSource(seed)), revoked: map[string]revocation{}}
	letters := func(n int) string {
		var b strings.Builder
		for range n {
			b.WriteByte("enppo"[w.rnd.Intn(5)])
			if strings.HasSuffix(b.String(), "o") {
				break
			}
		}
		return b.String()
	}
	a, b := w.seededLock("a", letters(4), 1), w.seededLock("b", letters(2), 2)
	w.locks = []*seededLock{a, b}
	if len(a.takes) > 0 {
		w.locks = append(w.locks, w.forked(a))
	}
	var said []string
	for i := range answersSteps {
		did := w.step(i)
		said = append(said, did, "  "+w.answers())
	}
	return said
}

func (w *walk) step(i int) string {
	k := w.locks[max(0, w.rnd.Intn(len(w.locks)+2)-2)]
	id := shareNo(w.rnd.Intn(2))
	switch n := w.rnd.Intn(22); {
	// A walk with no lock says little.
	case n < 3 || i == 0 && n < 14:
		at := w.rnd.Intn(len(k.at))
		l := k.at[at]
		l.Grant(w.passkey, w.browser, w.now, 2*time.Hour)
		var given string
		if w.rnd.Intn(4) > 0 {
			take := k.at[0].JoinTake(l.Head())
			take.Changes = append(take.Changes, k.takes[:at]...)
			given = "given " + w.g.Take(take) + ", "
		}
		return fmt.Sprintf("%sstart %s %d: %s", given, k.name, at, w.move(w.startMove(&l, fmt.Sprintf("op_%d", i), l.Head())).words(w.locks...))
	case n < 6:
		from := w.rnd.Intn(len(k.takes) + 1)
		to := from + w.rnd.Intn(len(k.takes)-from+1)
		take := locktest.Take(k.at[to].Head())
		if from == 0 {
			take = k.at[0].JoinTake(k.at[to].Head())
		}
		take.Changes = append(take.Changes, k.takes[from:to]...)
		if w.rnd.Intn(2) == 0 {
			take.NamesKey = protocol.EncodeBase64URL(k.key[:])
		}
		return fmt.Sprintf("take %s %d %d %v: %s", k.name, from, to, take.NamesKey != "", w.move(move{Take: &take}).words(w.locks...))
	case n < 7:
		return "off by hand: " + w.text(Forget(w.dir))
	case n < 8:
		at := w.rnd.Intn(len(k.at))
		return fmt.Sprintf("join %s %d: %s", k.name, at, w.text(Join(w.dir, k.at[at].ID, k.at[at].Head())))
	case n < 11:
		end := []time.Duration{-25 * time.Hour, -time.Minute, 10 * time.Minute, 3 * time.Hour}[w.rnd.Intn(4)]
		epoch := w.g.epoch - uint32(w.rnd.Intn(5)/4)
		return fmt.Sprintf("shared %s %v %d: %s", id, end, epoch, w.text(w.g.Shared(id, w.now.Add(end).UnixMilli(), epoch)))
	case n < 12:
		end := []time.Duration{-time.Minute, time.Minute, 5 * time.Hour}[w.rnd.Intn(3)]
		return fmt.Sprintf("shorten %s %v: %s", id, end, w.text(w.g.Shorten(id, w.now.Add(end).UnixMilli())))
	case n < 15:
		a, err := w.g.Connection(conn(), id, "")
		if err == nil {
			w.in = append(w.in, a)
		}
		return fmt.Sprintf("guest %s: %s", id, w.text(err))
	case n < 16:
		a, err := w.enterAt(k, w.rnd.Intn(len(k.at)))
		if err == nil {
			w.in = append(w.in, a)
		}
		return "owner: " + w.text(err)
	case n < 18:
		by := []time.Duration{time.Minute, 10 * time.Minute, 3 * time.Hour}[w.rnd.Intn(3)]
		w.now = w.now.Add(by)
		return fmt.Sprint("time ", by)
	case n < 19:
		return w.restart()
	case n < 20:
		return w.damage()
	}
	// The last of them was never given.
	id = shareNo(w.rnd.Intn(3))
	on := !w.g.Off()
	err := w.g.Revoke([]string{id})
	if on && err == nil {
		w.revoked[id] = revocation{w.g.epoch, w.now}
	}
	return fmt.Sprintf("revoke %s: %s", id, w.text(err))
}

// kept fails the walk where a revoked share is good, or would be given, under the secret it was revoked
// under and within the day.
func (w *walk) kept(id string) {
	r, ok := w.revoked[id]
	if !ok || r.epoch != w.g.epoch || w.g.Off() || w.g.Problem() != nil || w.now.Sub(r.at) >= 24*time.Hour {
		return
	}
	if w.g.ShareGood(id) || !w.g.ShareGone(id, true) || !w.g.ShareGone(id, false) {
		w.t.Errorf("%s was revoked %v ago, and a grant brings it back", id, w.now.Sub(r.at))
	}
}

func (w *walk) restart() string {
	what := "restart"
	if w.rnd.Intn(2) == 0 {
		what += " without what ran"
		w.must(os.Remove(filepath.Join(w.dir.Path(), usedFile)))
	}
	w.open()
	return what
}

// damage is of the lock file, or of a disk that does not take the marker, and the next one mends it.
func (w *walk) damage() string {
	full, file := filepath.Join(w.dir.Path(), markerFile+".tmp"), filepath.Join(w.dir.Path(), File)
	if w.whole != nil {
		w.must(w.dir.WriteFile(File, w.whole))
		w.whole = nil
		return "the file is back"
	}
	if os.Remove(full) == nil {
		return "the disk works"
	}
	switch raw, err := os.ReadFile(file); {
	case err != nil:
		return "nothing to damage"
	case w.rnd.Intn(2) == 0:
		w.whole = raw
		w.must(w.dir.WriteFile(File, []byte("{")))
		return "the file is damaged"
	}
	w.must(os.Mkdir(full, 0o700))
	w.must(os.Remove(filepath.Join(w.dir.Path(), markerFile)))
	w.open()
	return "the disk is full"
}

func (w *walk) must(err error) {
	w.t.Helper()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		w.t.Fatal(err)
	}
}

func shareNo(i int) string { return share[:len(share)-1] + strconv.Itoa(i+1) }

func (w *walk) enterAt(k *seededLock, at int) (Admission, error) {
	l := k.at[at]
	l.Grant(w.passkey, w.browser, w.now, 2*time.Hour)
	w.lock = &l
	return w.enter(w.browser)
}

func (w *walk) text(err error) string {
	if err == nil {
		return "yes"
	}
	return strings.ReplaceAll(err.Error(), w.dir.Path(), "")
}

func (w *walk) answers() string {
	s := []string{fmt.Sprintf("off %v, %s, epoch %d", w.g.Off(), w.text(w.g.Problem()), w.g.epoch)}
	listed := make([]wire.LockShare, 3)
	for i := range listed {
		id := shareNo(i)
		_, err := w.g.Connection(conn(), id, "")
		w.kept(id)
		s = append(s, fmt.Sprintf("guest %d: %s, %v, gone %v %v", i, w.text(err), w.g.ShareGood(id), w.g.ShareGone(id, true), w.g.ShareGone(id, false)))
		listed[i] = wire.LockShare{ID: id, Resource: "trm_01J00000000000000000000001", Grantee: "u_guest", Role: "terminal.viewer", NotAfter: 1}
	}
	b, err := w.g.Report(200, "", listed, true, nil, RosterAnswer{})
	var rep wire.LockReport
	if err != nil || json.Unmarshal(b, &rep) != nil {
		w.t.Fatalf("report: %s %v", b, err)
	}
	s = append(s, fmt.Sprintf("report: %s %d %v %v", rep.State, rep.Seq, rep.NamesKey != "", rep.SharesCut))
	for _, r := range rep.Shares {
		s = append(s, fmt.Sprintf("%s %v %d", r.ID[len(r.ID)-1:], r.Ended, r.NotAfter))
	}
	for _, a := range w.in {
		left, ends := w.g.Until(a)
		s = append(s, fmt.Sprintf("session: %s, %v %v", w.text(w.g.Holds(a)), left, ends))
	}
	for _, k := range w.locks {
		_, err := w.enterAt(k, len(k.at)-1)
		s = append(s, "owner under "+k.name+": "+w.text(err))
	}
	st, err := Inspect(w.dir, account)
	s = append(s, fmt.Sprintf("at the machine: on %v, joining %v, ended %v, %s", st.On, st.Joining, st.Ended, w.text(err)))
	if _, err := w.dir.ReadFile(File, maxFile); errors.Is(err, devstate.ErrNotExist) {
		s = append(s, "no file")
	}
	return strings.Join(s, "; ")
}
