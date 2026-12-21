// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"errors"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A browser on this machine's roster gets the machine's secret from the machine alone, sealed to
// a key it made for the one request and signed for, and the answer signed with the machine key.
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
		a.send(&wire.SecretResult{Envelope: env(), RequestID: m.ID, Reason: string(reason)})
	}
	rs := m.RS
	ev, err := opEvidence(&wire.OperationRequestMsg{DK: m.DK, DP: m.DP, RS: &rs, RH: m.RH, Ctr: m.Ctr, RC: m.RC})
	if err != nil {
		refuse(err)
		return
	}
	epk, err := protocol.DecodeBase64URL(m.EPK)
	if err != nil {
		refuse(err)
		return
	}
	a.rosterChanged()
	// As for an operation: a removal the browser brings is taken, with its new secret, before the
	// secret to answer with is read.
	a.roster.Offered(ev.Roster)
	sl, err := a.verifier.VerifySecretRequestSealing([]byte(m.Permit), epk, ev)
	b := a.verifier.SecretBinding()
	var behind *protocol.CounterBehind
	if errors.As(err, &behind) {
		msg, err := protocol.SecretBehind{SecretBinding: b, Key: [protocol.SecretKeyLen]byte(epk), Device: ev.Device,
			Counter: ev.Counter, Max: behind.Max}.Encode()
		if err != nil {
			refuse(err)
			return
		}
		a.logf("secret request %s: the counter of %s is behind this machine's (%d): told so", m.ID, ev.Device.Fingerprint(), behind.Max)
		a.send(&wire.SecretResult{Envelope: env(), RequestID: m.ID, CtrMax: behind.Max, Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(msg))})
		return
	}
	if err != nil {
		refuse(err)
		return
	}
	sealed, err := sl.Secret.SealTo(nil, b, sl.Binding.Epoch, epk)
	if err != nil {
		refuse(err)
		return
	}
	msg, err := protocol.SecretReply{SecretBinding: b, Epoch: sl.Binding.Epoch, Key: [protocol.SecretKeyLen]byte(epk),
		Device: ev.Device, Counter: ev.Counter, Sealed: sealed}.Encode()
	if err != nil {
		refuse(err)
		return
	}
	a.logf("secret request %s: answered for %s", m.ID, ev.Device.Fingerprint())
	a.send(&wire.SecretResult{Envelope: env(), RequestID: m.ID, Sealed: protocol.EncodeBase64URL(sealed),
		Epoch: sl.Binding.Epoch, Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(msg))})
}
