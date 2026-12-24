// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type vectors struct {
	LockID    string `json:"lock_id"`
	AccountID string `json:"account_id"`
	Now       int64  `json:"now"`
	Machine   struct {
		CPOrigin   string `json:"cp_origin"`
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
	} `json:"machine"`
	MachineKey string `json:"machine_key"`
	Messages   []struct {
		ID, Type, JSON string
		OK             bool
	} `json:"messages"`
	Chains []struct {
		ID, Shares string
		Parts      []string
	} `json:"chains"`
}

func readVectors(t *testing.T) (v vectors, text map[string]string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "lock-messages-v1.json"))
	if err != nil || json.Unmarshal(b, &v) != nil {
		t.Fatalf("the vectors: %v", err)
	}
	text = map[string]string{}
	for _, m := range v.Messages {
		text[m.ID] = m.JSON
	}
	return v, text
}

func opened[T any](t *testing.T, text string) (v T) {
	t.Helper()
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// The messages the browser is held to as well (web/dashboard/src/lock/messages.test.ts).
func TestLockMessages(t *testing.T) {
	v, _ := readVectors(t)
	for _, m := range v.Messages {
		if err := wire.ValidateType(m.Type, []byte(m.JSON)); (err == nil) != m.OK {
			t.Errorf("%s: %v", m.ID, err)
			continue
		}
		if !m.OK {
			continue
		}
		var again []byte
		var err error
		if m.Type == "lock_take" {
			again, err = json.Marshal(opened[wire.LockTake](t, m.JSON))
		} else {
			again, err = json.Marshal(opened[wire.LockReport](t, m.JSON))
		}
		if err != nil || string(again) != m.JSON {
			t.Errorf("%s: written again it is %s %v", m.ID, again, err)
		}
	}
}

// A machine takes the parts, and what it then reports is the vectors to the letter, but for its own
// key and where a long chain is divided.
func TestLockMessagesAreTheMachines(t *testing.T) {
	v, text := readVectors(t)
	key, err := hash32(v.MachineKey)
	if err != nil {
		t.Fatal(err)
	}
	id, err := hash32(v.LockID)
	if err != nil {
		t.Fatal(err)
	}
	whole := opened[wire.LockReport](t, text["report-whole"])
	head, err := hash32(whole.Head)
	if err != nil {
		t.Fatal(err)
	}
	on := func(t *testing.T, joins bool) *Gate {
		r := newRig(t)
		if joins {
			if err := Join(r.dir, id, head); err != nil {
				t.Fatal(err)
			}
		}
		g, err := Open(Config{Dir: r.dir, Account: v.AccountID, Key: key, Now: func() time.Time { return time.Unix(v.Now, 0) },
			Machine: lock.Machine{CPOrigin: v.Machine.CPOrigin, MachineID: v.Machine.MachineID, KeyVersion: v.Machine.KeyVersion}})
		if err != nil {
			t.Fatal(err)
		}
		return g
	}
	for _, c := range v.Chains {
		if !strings.HasPrefix(c.Parts[0], "take-") {
			parts := []wire.LockReport{}
			for _, p := range c.Parts {
				parts = append(parts, opened[wire.LockReport](t, text[p]))
			}
			for _, p := range parts[:len(parts)-1] {
				if !p.More || p.Shares != nil || p.SharesCut || p.Endorsement != "" {
					t.Errorf("%s: a part before the last: %+v", c.ID, p)
				}
			}
			last := parts[len(parts)-1]
			said := "all"
			if last.Shares == nil {
				said = "unread"
			} else if last.SharesCut {
				said = "cut"
			}
			if last.More || said != c.Shares {
				t.Errorf("%s: its last part says %q of the shares, want %q", c.ID, said, c.Shares)
			}
			continue
		}
		t.Run(c.ID, func(t *testing.T) {
			offered, joined := on(t, false), on(t, true)
			for i, p := range c.Parts {
				take := opened[wire.LockTake](t, text[p])
				if got := offered.Take(take); got != "" {
					t.Fatalf("%s on offer: refused %q", p, got)
				}
				want := refusedGap
				if i == len(c.Parts)-1 {
					want = ""
				}
				if got := joined.Take(take); got != want {
					t.Fatalf("%s where the machine joins: refused %q, want %q", p, got, want)
				}
			}
			if !offered.Off() || offered.offer == nil || offered.offer.chain.Head != whole.Head {
				t.Errorf("the chain on offer is not at the head")
			}
			if joined.Off() || joined.Problem() != nil {
				t.Fatalf("the machine that joined: %v", joined.Problem())
			}
			if got := joined.Take(opened[wire.LockTake](t, text["take-endorsement-alone"])); got != "" {
				t.Fatalf("the endorsement: refused %q", got)
			}
			// As the machine's list has them, which knows neither what the owner proved nor when it ends.
			listed := append([]wire.LockShare{}, whole.Shares...)
			for i, s := range listed {
				if !s.Ended {
					if err := joined.Shared(s.ID, s.NotAfter, joined.epoch); err != nil {
						t.Fatal(err)
					}
					listed[i].NotAfter++
				}
				listed[i].Ended = false
			}
			own := protocol.EncodeBase64URL(joined.key.PublicKey().Bytes())
			for id, ask := range map[string]struct {
				from   uint32
				shares []wire.LockShare
			}{
				"report-whole": {0, listed}, "report-rest": {2, listed},
				"report-shares-unread": {0, nil}, "report-no-shares": {0, []wire.LockShare{}},
			} {
				b, err := joined.Report(ask.from, "", ask.shares)
				if got := strings.Replace(string(b), own, whole.Key, 1); err != nil || got != text[id] {
					t.Errorf("%s: the machine says %s %v", id, got, err)
				}
			}
		})
	}
}
