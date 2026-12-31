// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The page is told the machine's key so it can check the machine's signature over the offer; the
// offer carries that signature and the answer carries only the page's description. Sign-in is all
// a page needs: an engine of the last stable release is reached the same way as today's.
func TestConnectionNamesTheMachineKey(t *testing.T) {
	parallel(t)
	for name, proto := range map[string][]int{"sealed": nil, "stable": stableProto} {
		h := cptest.New(t, cptest.WithFastTiming)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
		m.Proto = proto
		ctl := m.Connect(t, h)
		m.SnapshotV2(t, ctl, 1, nil, nil, cptest.Terminal(trm))
		sig := b.Signal()
		resp := b.Connections(m.ID, trm, "auto")
		if resp.Status != http.StatusCreated {
			t.Fatalf("%s: connect: %d %s", name, resp.Status, resp.Body)
		}
		cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
		if cr.HostKey != (wire.HostKey{Pub: protocol.EncodeBase64URL(m.A.Pub), KeyVersion: m.KeyVersion}) {
			t.Fatalf("%s: host key %+v", name, cr.HostKey)
		}
		sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
		cptest.Expect[wire.ConnectionRequest](t, ctl, wait)
		hp := protocol.EncodeBase64URL(make([]byte, 64))
		ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: hp})
		if o := cptest.Expect[wire.ConnectionOffer](t, sig, wait); o.CID != cr.CID || o.SDP != "v=0\r\n" || o.HP != hp {
			t.Fatalf("%s: offer %+v", name, o)
		}
		sent := cptest.Answer(cr.CID)
		sig.Send(sent)
		if got := cptest.Expect[wire.ConnectionAnswer](t, ctl, wait); got.CID != sent.CID || got.SDP != sent.SDP {
			t.Fatalf("%s: answer %+v", name, got)
		}
		ctl.Close()
	}
}

// The proof a requesting machine owes is the control channel's alone. A browser that sends one has its
// socket closed, and the machine is sent no answer.
func TestABrowsersAnswerHasNoMachinesProof(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr, _ := connect(t, w, sig)
	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: cptest.RandomB64(64)})
	cptest.Expect[wire.ConnectionOffer](t, sig, wait)
	b, err := wire.Encode(wire.ChanSignaling, cptest.Answer(cr.CID))
	if err != nil {
		t.Fatal(err)
	}
	sig.SendRaw(append(bytes.TrimSuffix(b, []byte("}")), fmt.Sprintf(`,"peer":{"alg":"Ed25519","key":%q,"sig":%q}}`,
		cptest.RandomB64(32), cptest.RandomB64(64))...))
	if code := sig.CloseCode(wait); code != wire.SignalingProtocol {
		t.Errorf("the browser's socket closed with %d, want %d", code, wire.SignalingProtocol)
	}
	for {
		switch m := w.ctl.Recv(200 * time.Millisecond).(type) {
		case nil:
			return
		case *wire.ConnectionAnswer:
			t.Fatalf("the machine was sent the answer: %+v", m)
		}
	}
}
