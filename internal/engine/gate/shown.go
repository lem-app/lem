// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
)

// Code is what a browser is told of a refusal: what it can do next, and nothing it could not find
// out by reading the lock.
type Code string

const (
	PassRequired  Code = "pass_required"
	PassEnded     Code = "pass_ended"
	MachineBehind Code = "machine_behind"
	BrowserBehind Code = "browser_behind"
	Clock         Code = "clock"
	AskAgain      Code = "ask_again"
	Unreadable    Code = "unreadable"
	// The disk took no write that Lock needs, or gave no read. It goes on by itself once it does.
	Unwritable Code = "unwritable"
)

// Refusal is why this machine did not admit somebody. Detail is for the machine's own log.
type Refusal struct {
	Code   Code
	Detail string
}

func (r *Refusal) Error() string { return "lock: " + string(r.Code) + ": " + r.Detail }

func refuse(code Code, detail string) error { return &Refusal{Code: code, Detail: detail} }

// CodeOf is "" for an error that is no Refusal.
func CodeOf(err error) Code {
	var r *Refusal
	if errors.As(err, &r) {
		return r.Code
	}
	return ""
}

// What a browser shows, once opened: one byte for its kind, and for the pass's own browser the
// head it holds, its signature over this one connection, operation or secret request, and the
// signed pass.
const shownPass = 1

type shown struct {
	head [32]byte
	sig  []byte
	pass lock.Signed
}

const sigLen = 64

func (g *Gate) open(sealed string) (shown, error) {
	raw, err := protocol.DecodeBase64URL(sealed)
	// One zero byte is a browser that knows of Lock and has no pass.
	if err != nil || len(raw) <= 1 {
		return shown{}, refuse(PassRequired, "no pass was shown")
	}
	b, err := protocol.OpenLockShown(g.box, g.key, raw)
	if err != nil {
		return shown{}, refuse(AskAgain, "what was shown is not sealed to this machine's present key")
	}
	if len(b) < 1+32+sigLen || b[0] != shownPass {
		return shown{}, refuse(PassRequired, "what was shown is no pass this machine reads")
	}
	pass, err := lock.DecodeSigned(b[1+32+sigLen:])
	if err != nil {
		return shown{}, refuse(PassRequired, "the pass shown: "+err.Error())
	}
	return shown{head: [32]byte(b[1:33]), sig: b[33 : 33+sigLen], pass: pass}, nil
}

func refusalOf(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, lock.ErrExpired):
		return refuse(PassEnded, err.Error())
	case errors.Is(err, lock.ErrIssuedAhead), errors.Is(err, lock.ErrProofTime):
		return refuse(Clock, err.Error())
	}
	return refuse(PassRequired, err.Error())
}
