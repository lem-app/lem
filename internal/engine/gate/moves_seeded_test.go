// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// Moves drawn from a seed, in words: protocol/vectors/lock-moves-seeded-v1.json. Each side signs its own
// statements and has to come to the same end, the gate here and the dashboard's machine in
// web/dashboard/src/lock/moves.test.ts.
type seededCase struct {
	// The Changes of lock a and of lock b, a letter each: p adds a passkey, e ends every pass, n names a
	// passkey, o turns the lock off. Lock f is a with another last Change, which ends every pass.
	A string `json:"a"`
	B string `json:"b"`
	// What is done, and how the machine stands after it: why not or "ok", its state, the lock it tells and
	// after how many Changes, "key" for a new lock key and "named" for the key to the names.
	Moves [][2]string `json:"moves"`
}

const seededCases = 700

type seededLock struct {
	name   string
	at     []locktest.Lock
	takes  []string
	key    [32]byte
}

func (r *rig) seededLock(name, letters string, key byte) *seededLock {
	l := r.newLock()
	k := &seededLock{name: name, key: [32]byte{key}, at: []locktest.Lock{*l}}
	for i, c := range letters {
		bend := locktest.TurnOff
		switch c {
		case 'p':
			bend = locktest.Add(locktest.NewPasskey())
		case 'e':
			bend = locktest.NewEpoch
		case 'n':
			bend = locktest.Name(k.key, 0, fmt.Sprint(i))
		}
		k.takes = append(k.takes, locktest.Text(l.Change(r.passkey, bend)))
		k.at = append(k.at, *l)
	}
	return k
}

func (r *rig) forked(a *seededLock) *seededLock {
	last := len(a.takes) - 1
	side := a.at[last]
	f := &seededLock{name: "f", key: a.key}
	f.takes = append(append(f.takes, a.takes[:last]...), locktest.Text(side.Change(r.passkey, locktest.NewEpoch)))
	f.at = append(append(f.at, a.at[:last+1]...), side)
	return f
}

func seededCaseOf(t *testing.T, seed int64) seededCase {
	rnd := rand.New(rand.NewSource(seed))
	letters := func(n int, off bool) string {
		var b strings.Builder
		for i := range n {
			if off && i == n-1 {
				b.WriteByte('o')
			} else {
				b.WriteByte("enpp"[rnd.Intn(4)])
			}
		}
		return b.String()
	}
	c := seededCase{A: letters(1+rnd.Intn(4), rnd.Intn(3) == 0), B: letters(rnd.Intn(3), false)}
	r, g := newRig(t), newRig(t)
	a, b := r.seededLock("a", c.A, 1), r.seededLock("b", c.B, 2)
	f := r.forked(a)
	// From here on some come with a head that is not theirs.
	wild := seed > 400
	for len(c.Moves) < 7 {
		k := []*seededLock{a, a, a, b, f}[rnd.Intn(5)]
		var m move
		var words string
		if rnd.Intn(8) == 0 {
			m.After = []int64{300, 601}[rnd.Intn(2)]
			words = fmt.Sprintf("+%d ", m.After)
			r.now = r.now.Add(time.Duration(m.After) * time.Second)
		}
		switch rnd.Intn(10) {
		case 0:
			m.OffByHand = true
			words += "hand"
		case 1:
			if g.g.content.Chain != nil {
				// It joins none then.
				m.OffByHand = true
				words += "hand"
				break
			}
			n := rnd.Intn(len(k.at))
			id, head := k.at[n].ID, k.at[n].Head()
			m.Join = &moveJoin{LockID: protocol.EncodeBase64URL(id[:]), Head: protocol.EncodeBase64URL(head[:])}
			words += fmt.Sprintf("join %s %d", k.name, n)
		case 2, 3, 4:
			n := rnd.Intn(len(k.at))
			l, over := k.at[n], n
			words += fmt.Sprintf("start %s %d", k.name, n)
			if n == 0 && rnd.Intn(2) == 0 {
				r.browser.Pass = l.First
				words += " first"
			} else {
				l.Grant(r.passkey, r.browser, r.now, time.Hour)
			}
			if wild && rnd.Intn(3) == 0 {
				over = 0
				words += " head 0"
			}
			m.Start = r.startMove(&l, fmt.Sprintf("op_%d", len(c.Moves)), k.at[over].Head()).Start
		default:
			from := rnd.Intn(len(k.takes) + 1)
			to := from + rnd.Intn(len(k.takes)-from+1)
			head := to
			words += fmt.Sprintf("take %s %d %d", k.name, from, to)
			if wild && rnd.Intn(2) == 0 {
				head = rnd.Intn(len(k.at))
				words += fmt.Sprintf(" head %d", head)
			}
			take := locktest.Take(k.at[head].Head())
			if from == 0 && rnd.Intn(3) > 0 {
				take = k.at[0].JoinTake(k.at[head].Head())
				words += " first"
			}
			take.Changes = append(take.Changes, k.takes[from:to]...)
			if rnd.Intn(3) == 0 {
				take.NamesKey = protocol.EncodeBase64URL(k.key[:])
				words += " key"
			}
			m.Take = &take
		}
		c.Moves = append(c.Moves, [2]string{words, g.move(m).words(a, b, f)})
	}
	return c
}

func (m moved) words(locks ...*seededLock) string {
	why, lock := "ok", "-"
	if m.Refused != "" {
		why = m.Refused
	}
	for _, k := range locks {
		for n, l := range k.at {
			if head := l.Head(); lock == "-" && m.Head == protocol.EncodeBase64URL(head[:]) && m.LockID == protocol.EncodeBase64URL(l.ID[:]) {
				lock = fmt.Sprintf("%s%d", k.name, n)
			}
		}
	}
	s := why + " " + m.State + " " + lock
	if m.NewKey {
		s += " key"
	}
	if m.Named {
		s += " named"
	}
	if m.NoShares {
		s += " no-shares"
	}
	return s
}

func TestMovesSeeded(t *testing.T) {
	var out bytes.Buffer
	for seed := int64(1); seed <= seededCases; seed++ {
		b, err := json.Marshal(seededCaseOf(t, seed))
		if err != nil {
			t.Fatal(err)
		}
		out.WriteString(map[bool]string{true: "[\n", false: ",\n"}[seed == 1])
		out.Write(b)
	}
	out.WriteString("\n]\n")
	if *printMoves {
		fmt.Print(out.String())
		return
	}
	kept, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "vectors", "lock-moves-seeded-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	got, want := strings.Split(out.String(), "\n"), strings.Split(string(kept), "\n")
	for i := range got {
		if i >= len(want) || got[i] != want[i] {
			t.Fatalf("seed %d: the gate goes\n%s\nwhere the vectors have another:\n%s", i, got[i], strings.Join(want[min(i, len(want)):min(i+1, len(want))], ""))
		}
	}
	if len(want) != len(got) {
		t.Fatalf("the vectors have %d lines, and the seeds make %d", len(want), len(got))
	}
}
