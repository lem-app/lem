// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"slices"
	"strings"
)

type rosterMachine struct {
	ID         string `json:"machine"`
	KeyVersion uint32 `json:"key_version"`
	Alg        string `json:"alg"`
	KeyID      string `json:"key_id"`
}

type rosterFields struct {
	LockID    string          `json:"lock_id"`
	AccountID string          `json:"account_id"`
	Epoch     string          `json:"epoch"`
	Seq       uint32          `json:"seq"`
	Machines  []rosterMachine `json:"machines"`
}

type rosterStatement struct {
	ID string `json:"id"`
	// As in statementCase.
	Want string `json:"want"`
	// Absent where the encoding is none that fields could give.
	Fields    *rosterFields `json:"fields,omitempty"`
	Encoding  string        `json:"encoding"`
	Challenge string        `json:"challenge"`
	Head      string        `json:"head,omitempty"`
}

type rosterCase struct {
	ID    string `json:"id"`
	State string `json:"state"`
	// The statement of the roster held, if one is.
	Held   string `json:"held,omitempty"`
	Signed string `json:"signed"`
	Want   string `json:"want"`
	// Whether it takes the place of the one held.
	Taken bool `json:"taken"`
}

type rosters struct {
	Statements []rosterStatement `json:"statements"`
	Cases      []rosterCase      `json:"cases"`
}

func (r rosterFields) encode() []byte {
	b := cat(tag("lem-net-roster-v1"), unb64(r.LockID), lp([]byte(r.AccountID)), unb64(r.Epoch), u32(r.Seq), []byte{byte(len(r.Machines))})
	for _, m := range r.Machines {
		b = cat(b, lp([]byte(m.ID)), u32(m.KeyVersion), lp([]byte(m.Alg)), unb64(m.KeyID))
	}
	return b
}

func rosterOf(names ...string) (out []rosterMachine) {
	for _, n := range names {
		out = append(out, rosterMachine{ID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9" + n, KeyVersion: 1, Alg: "Ed25519", KeyID: b64(stream("machine key ID "+n, 32))})
	}
	return out
}

func numbered(n int) (out []string) {
	for i := range n {
		out = append(out, fmt.Sprintf("%03d", i))
	}
	return out
}

func rosterSection(c *corpus) {
	phone, laptop, windows := es256("phone"), es256("laptop"), authenticator{id: stream("windows id", 32), alg: -257, key: rsaKey("windows", 2048)}
	state := trust{LockID: lockID, AccountID: account, Seq: 4, Epoch: epoch("roster"), Prev: b64(stream("head before the roster", 32)), Locked: true, RPID: rpID,
		Origins: []string{origin}, Passkeys: []passkey{phone.entry(), windows.entry()}}
	off := state
	off.Locked = false
	c.States["roster"], c.States["roster-lock-off"] = b64(state.state()), b64(off.state())

	good := rosterFields{LockID: lockID, AccountID: account, Epoch: state.Epoch, Seq: 3, Machines: rosterOf("MA", "MB", "MC")}
	bent := func(bend func(*rosterFields)) rosterFields {
		f := good
		f.Machines = slices.Clone(f.Machines)
		if bend != nil {
			bend(&f)
		}
		return f
	}
	raw := func(id, want string, fields *rosterFields, enc []byte) {
		s := rosterStatement{ID: id, Want: want, Fields: fields, Encoding: b64(enc), Challenge: b64(hash(enc))}
		if want == "" {
			s.Head = b64(hash(cat(tag("lem-net-roster-head-v1"), enc)))
		}
		c.Rosters.Statements = append(c.Rosters.Statements, s)
	}
	add := func(id, want string, bend func(*rosterFields)) {
		f := bent(bend)
		raw(id, want, &f, f.encode())
	}
	add("roster", "", nil)
	add("one-machine", "", func(f *rosterFields) { f.Machines = f.Machines[:1] })
	add("128-machines", "", func(f *rosterFields) { f.Machines = rosterOf(numbered(128)...) })
	add("129-machines", "machines", func(f *rosterFields) { f.Machines = rosterOf(numbered(129)...) })
	add("no-machine", "machines", func(f *rosterFields) { f.Machines = []rosterMachine{} })
	add("first-sequence", "", func(f *rosterFields) { f.Seq = 1 })
	add("highest-sequence", "", func(f *rosterFields) { f.Seq = 1<<32 - 1 })
	add("sequence-zero", "number", func(f *rosterFields) { f.Seq = 0 })
	add("lock-id-zero", "lock-id", func(f *rosterFields) { f.LockID = none })
	add("account-empty", "account-id", func(f *rosterFields) { f.AccountID = "" })
	add("epoch-zero", "epoch", func(f *rosterFields) { f.Epoch = none })
	add("out-of-order", "machines", func(f *rosterFields) { f.Machines[1], f.Machines[2] = f.Machines[2], f.Machines[1] })
	add("one-machine-twice", "machines", func(f *rosterFields) { f.Machines[1] = f.Machines[0] })
	add("one-machine-under-two-keys", "machines", func(f *rosterFields) {
		f.Machines[1].ID, f.Machines[1].KeyVersion = f.Machines[0].ID, 2
	})
	add("machine-id-empty", "machines", func(f *rosterFields) { f.Machines[0].ID = "" })
	add("machine-id-space", "machines", func(f *rosterFields) { f.Machines[0].ID = "m 1" })
	add("machine-id-longest", "", func(f *rosterFields) { f.Machines[0].ID = strings.Repeat("a", 255) })
	add("machine-id-too-long", "machines", func(f *rosterFields) { f.Machines[0].ID = strings.Repeat("a", 256) })
	add("highest-key-version", "", func(f *rosterFields) { f.Machines[0].KeyVersion = 1<<32 - 1 })
	add("key-version-zero", "number", func(f *rosterFields) { f.Machines[0].KeyVersion = 0 })
	add("algorithm-to-come", "", func(f *rosterFields) { f.Machines[0].Alg = "ML-DSA-65" })
	add("algorithm-longest", "", func(f *rosterFields) { f.Machines[0].Alg = strings.Repeat("A", 32) })
	add("algorithm-too-long", "algorithm", func(f *rosterFields) { f.Machines[0].Alg = strings.Repeat("A", 33) })
	add("algorithm-empty", "algorithm", func(f *rosterFields) { f.Machines[0].Alg = "" })
	add("algorithm-underscore", "algorithm", func(f *rosterFields) { f.Machines[0].Alg = "ML_DSA_65" })
	filling := func(over int) func(*rosterFields) {
		return func(f *rosterFields) {
			f.Machines = rosterOf(numbered(128)...)
			for i := range f.Machines {
				f.Machines[i].ID += strings.Repeat("a", 51)
			}
			f.Machines[127].ID += strings.Repeat("a", 16<<10+over-len(f.encode()))
		}
	}
	add("16-kib", "", filling(0))
	add("a-byte-over-16-kib", "size", filling(1))
	enc := good.encode()
	raw("cut-short", "encoding", nil, enc[:len(enc)-1])
	raw("a-byte-after-it", "encoding", nil, append(slices.Clone(enc), 0))
	raw("another-version", "kind", nil, cat(tag("lem-net-roster-v2"), enc[len("lem-net-roster-v1")+1:]))

	judge := func(id, want, at string, held *rosterFields, a attempt) {
		rc := rosterCase{ID: id, State: at, Signed: b64(a.signed()), Want: want, Taken: want == ""}
		if held != nil {
			rc.Held = b64(held.encode())
		}
		c.Rosters.Cases = append(c.Rosters.Cases, rc)
	}
	by := func(a authenticator, bend func(*rosterFields)) attempt { return newAttempt(a, bent(bend).encode()) }
	seq := func(n uint32) func(*rosterFields) { return func(f *rosterFields) { f.Seq = n } }
	held := &good
	judge("the-first", "", "roster", nil, by(phone, nil))
	judge("signed-with-rs256", "", "roster", nil, by(windows, nil))
	judge("the-next", "", "roster", held, by(phone, seq(4)))
	judge("some-between-missed", "", "roster", held, by(phone, seq(9)))
	judge("the-highest-sequence", "", "roster", held, by(phone, seq(1<<32-1)))
	judge("the-one-before", "sequence", "roster", held, by(phone, seq(2)))
	judge("another-with-its-sequence", "fork", "roster", held, by(phone, func(f *rosterFields) { f.Machines = f.Machines[:2] }))
	judge("the-same", "", "roster", held, by(phone, nil))
	judge("the-same-signed-by-another", "", "roster", held, by(windows, nil))
	for i := range 2 {
		c.Rosters.Cases[len(c.Rosters.Cases)-1-i].Taken = false
	}
	judge("a-stranger", "not-signed", "roster", nil, by(laptop, nil))
	impostor := by(phone, nil)
	impostor.signer = &laptop
	judge("another-key-under-a-credential-of-the-set", "not-signed", "roster", nil, impostor)
	judge("another-account", "other-account", "roster", nil, by(phone, func(f *rosterFields) { f.AccountID = "u_other" }))
	judge("another-lock", "other-lock", "roster", nil, by(phone, func(f *rosterFields) { f.LockID = otherLockID }))
	judge("another-epoch", "epoch", "roster", held, by(phone, func(f *rosterFields) { f.Epoch, f.Seq = epoch("before the roster"), 5 }))
	judge("almost-the-epoch", "epoch", "roster", nil, by(phone, func(f *rosterFields) { f.Epoch = almost(f.Epoch) }))
	judge("lock-off", "not-locked", "roster-lock-off", nil, by(phone, nil))
	judge("out-of-order-and-signed", "machines", "roster", nil, by(phone, func(f *rosterFields) { slices.Reverse(f.Machines) }))
	unverified := by(phone, nil)
	unverified.flags &^= uv
	judge("user-verified-clear", "user-verified", "roster", nil, unverified)
	elsewhere := by(phone, nil)
	elsewhere.client = clientData("webauthn.get", hash(elsewhere.statement), "https://lem.example", "")
	judge("another-origin", "origin", "roster", nil, elsewhere)
	otherRP := by(phone, nil)
	otherRP.rpID = "app.lem.example"
	judge("another-rp-id", "rp-id-hash", "roster", nil, otherRP)
	judge("a-change", "kind", "roster", nil, newAttempt(phone, state.next(nil).change()))
	judge("a-pass", "kind", "roster", nil, newAttempt(phone, passFields{LockID: lockID, AccountID: account,
		BrowserKey: b64(point(p256Key("browser"))), IssuedAt: now, NotAfter: now + day, Epoch: state.Epoch}.encode()))
}
