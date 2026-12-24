// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"errors"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The owner's browser gets the machine's secret from the machine alone, sealed to a key it made
// for the one request, which the owner's permit binds, and the answer signed with the machine key.
// A refusal says why to the audit only, and nothing to the browser, which then hears no answer.
func (a *Engine) onSecretRequest(m *wire.SecretRequestMsg) {
	refuse := func(err error) {
		reason := protocol.ReasonMalformed
		var re *protocol.RejectError
		if errors.As(err, &re) {
			reason = re.Reason
			a.logf("secret request %s: refused: %s (%s)", m.ID, re.Reason, re.Detail)
		} else {
			a.logf("secret request %s: refused: %v", m.ID, err)
		}
		code := ""
		if isLocked(err) {
			reason, code = protocol.ReasonPrincipal, a.lockCode(err, m.Lock)
		}
		a.send(&wire.SecretResult{Envelope: env(), RequestID: m.ID, Reason: string(reason), Lock: code})
	}
	epk, err := protocol.DecodeBase64URL(m.EPK)
	if err != nil {
		refuse(err)
		return
	}
	if err := a.verifier.VerifySecretRequest([]byte(m.Permit), epk); err != nil {
		refuse(err)
		return
	}
	// The secret first and the judgement after it, so that one made when Lock goes on in between
	// never goes to a browser judged before.
	a.gate.Off()
	sl := a.verifier.Sealing()
	if err := a.gate.SecretRequest(protocol.SecretRequestHash(epk), m.Lock); err != nil {
		refuse(err)
		return
	}
	b := a.verifier.SecretBinding()
	sealed, err := sl.Secret.SealTo(nil, b, sl.Binding.Epoch, epk)
	if err != nil {
		refuse(err)
		return
	}
	msg, err := protocol.SecretReply{SecretBinding: b, Epoch: sl.Binding.Epoch, Key: [protocol.SecretKeyLen]byte(epk),
		Sealed: sealed}.Encode()
	if err != nil {
		refuse(err)
		return
	}
	c := a.session()
	if c == nil {
		return
	}
	c.sendNames(sl.Binding.Epoch)
	a.logf("secret request %s: answered", m.ID)
	a.sendOn(c, &wire.SecretResult{Envelope: env(), RequestID: m.ID, Sealed: protocol.EncodeBase64URL(sealed),
		Epoch: sl.Binding.Epoch, Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(msg))})
}
