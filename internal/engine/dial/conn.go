// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var (
	errCertificate = errors.New("dial: the machine met is not the one that signed the offer")
	errSignaling   = errors.New("dial: the control plane broke the connection's protocol")
	errPathLost    = errors.New("dial: the path to the other machine was lost")
	errLate        = errors.New("dial: the handshake took too long")
)

// relayAfter is how long a direct attempt may take from this side's answer, where its checks start, before the
// relay is asked for, as in the browser.
const relayAfter = 10 * time.Second

// inboxMost is two rounds of the candidates one round may bring: more than that waiting is a flood.
const inboxMost = 2 * wire.MaxICEPerCID

// What waits to be taken by run, beside the control plane's messages.
type (
	back     struct{}
	iceState webrtc.ICEConnectionState
	hostPing string
	due      int
)

// conn is one connection to another machine, which answers what that one offers. run alone reads its
// inbox and works its peer connection.
type conn struct {
	d         *Dialer
	call      *call
	rec       Record
	transport protocol.Transport
	rid, cid  string
	net       Network

	ctx   context.Context
	end   context.CancelCauseFunc
	inbox chan any

	cert         webrtc.Certificate
	own, far     protocol.Fingerprint
	permit, host string
	servers      []wire.ICEServer
	pc           *webrtc.PeerConnection
	answered     bool
	iceIn        int
	early        []string
	restart      restart
	stopDirect   func() bool

	checked sync.Once
	trusted bool
	// Of the library's reader of the channel, until the connection is made.
	channel *webrtc.DataChannel
	greeted bool
	sess    *session

	// The candidates of this side, held until the answer they follow is sent.
	iceMu     sync.Mutex
	gathering *webrtc.PeerConnection
	holding   bool
	held      []string
	iceOut    int
	gotRelay  chan bool
}

func newConn(d *Dialer, c *call, transport protocol.Transport) *conn {
	n := &conn{d: d, call: c, rec: c.rec, transport: transport, rid: newID(), inbox: make(chan any, inboxMost)}
	n.net = d.cfg.Network(n.relay())
	n.ctx, n.end = context.WithCancelCause(c.ctx)
	return n
}

func (c *conn) relay() bool { return c.transport == protocol.TransportRelay }

func (c *conn) push(v any) {
	select {
	case c.inbox <- v:
	default:
		c.end(fmt.Errorf("%w: more messages than are taken", errSignaling))
	}
}

func (c *conn) run() error {
	defer c.end(ErrStopped)
	defer c.d.cfg.Clock.AfterFunc(protocol.HandshakeDeadline, func() { c.d.late(c) })()
	c.d.asks(c)
	err := c.open()
	for err == nil {
		select {
		case <-c.ctx.Done():
			err = context.Cause(c.ctx)
		case v := <-c.inbox:
			err = c.take(v)
		}
	}
	return c.finish(err)
}

// finish tells the control plane, and says what became of the attempt.
func (c *conn) finish(err error) error {
	if ended := context.Cause(c.ctx); ended != nil {
		err = ended
	}
	c.end(err)
	if c.restart.stop != nil {
		c.restart.stop()
	}
	if c.stopDirect != nil {
		c.stopDirect()
	}
	made := c.d.isMade(c)
	if made {
		c.sess.end(err)
	}
	var closed *ClosedError
	var refused *RefusedError
	told := errors.As(err, &closed) || errors.As(err, &refused)
	if cid := c.d.forget(c); cid != "" && (made || !told) {
		c.send(&wire.PeerClosed{Envelope: c.d.cfg.Envelope(), CID: cid, Reason: reasonOf(err)})
	}
	switch {
	case c.pc == nil:
	case c.answered:
		_ = c.pc.Close()
	default:
		retire(c.pc)
	}
	// What ends an attempt that this side had answered may be its path: the control plane tells that from a
	// refusal in no other way.
	if c.answered && !made && (closed != nil || refused != nil || errors.Is(err, errLate) || errors.Is(err, errPathLost)) {
		err = fmt.Errorf("%w: %w", ErrNoPath, err)
	}
	return err
}

func reasonOf(err error) string {
	switch {
	case errors.Is(err, ErrEnded):
		return "revoked"
	case errors.Is(err, errIdle):
		return "peer"
	}
	return "failed"
}

// retire closes a peer connection once its gathering ends: closed at once, an allocation granted late
// would hold the relay's quota.
func retire(pc *webrtc.PeerConnection) {
	gathered := webrtc.GatheringCompletePromise(pc)
	go func() {
		select {
		case <-gathered:
		case <-time.After(wire.RetireGrace):
		}
		_ = pc.Close()
	}()
}

func (c *conn) send(msg any) { c.d.cfg.Send(msg) }

// await takes messages until one of type T, and the candidates that come before it.
func await[T any](c *conn) (T, error) {
	var none T
	for {
		select {
		case <-c.ctx.Done():
			return none, context.Cause(c.ctx)
		case v := <-c.inbox:
			if m, ok := v.(T); ok {
				return m, nil
			}
			if ice, ok := v.(*wire.PeerICE); ok {
				if err := c.onRemote(ice); err != nil {
					return none, err
				}
				continue
			}
			return none, ended(v)
		}
	}
}

func ended(v any) error {
	switch m := v.(type) {
	case *wire.PeerError:
		return &RefusedError{Code: m.Code, Wait: time.Duration(m.Wait) * time.Second}
	case *wire.PeerClosed:
		return &ClosedError{Reason: m.Reason}
	}
	return fmt.Errorf("%w: %T out of turn", errSignaling, v)
}

// open goes as far as this side's answer.
func (c *conn) open() error {
	var err error
	if c.cert, c.own, err = c.d.cfg.Certificate(); err != nil {
		return err
	}
	c.send(&wire.PeerConnect{Envelope: c.d.cfg.Envelope(), RID: c.rid, Machine: c.rec.Machine, Resource: c.rec.Resource,
		Grant: c.rec.ID, CNF: c.own.X5tS256(), Transport: string(c.transport)})
	m, err := await[*wire.PeerConnection](c)
	if err != nil {
		return err
	}
	if err := c.named(m); err != nil {
		return err
	}
	offer, err := await[*wire.PeerOffer](c)
	if err != nil {
		return err
	}
	if c.far, err = c.verify(offer); err != nil {
		return err
	}
	return c.answer(offer.SDP)
}

func (c *conn) named(m *wire.PeerConnection) error {
	if m.Transport != string(c.transport) {
		return fmt.Errorf("%w: %s and not the %s asked for", errSignaling, m.Transport, c.transport)
	}
	pub, err := protocol.DecodeBase64URL(m.HostKey.Key)
	if err != nil {
		return ErrChanged
	}
	key, err := protocol.ParseMachineKey(m.HostKey.Alg, pub)
	if err != nil || key.ID() != c.rec.KeyID || m.HostKey.KeyVersion != c.rec.KeyVersion {
		return ErrChanged
	}
	c.permit, c.host, c.servers = m.Permit, m.HostKey.Key, m.ICEServers
	return nil
}

func (c *conn) verify(m *wire.PeerOffer) (protocol.Fingerprint, error) {
	fp, err := protocol.VerifyOffer(protocol.OfferCheck{CPOrigin: c.d.cfg.Origin, CID: c.cid, MachineID: c.rec.Machine,
		KeyVersion: c.rec.KeyVersion, Permit: c.permit, HostKey: c.host, Proof: m.HP, OfferSDP: m.SDP})
	if err != nil {
		return fp, fmt.Errorf("%w: %w", ErrChanged, err)
	}
	return fp, nil
}

// answer makes the peer connection for the first offer. A relay is asked over UDP first, and over TCP
// and TLS only when that gives nothing: each URL costs one of the user's allocations.
func (c *conn) answer(offer string) error {
	tiers := [][]wire.ICEServer{c.servers}
	if first, fallback, ok := wire.RelayTiers(c.servers); ok && c.relay() {
		tiers = [][]wire.ICEServer{first, fallback}
	}
	if err := c.net.Refresh(c.ctx.Done()); err != nil {
		return err
	}
	for i, servers := range tiers {
		if err := c.connect(servers); err != nil {
			return err
		}
		sdp, err := c.describe(offer)
		if err != nil {
			return err
		}
		if i == len(tiers)-1 || c.relayGathered() {
			return c.sendAnswer(sdp, true)
		}
		if err := context.Cause(c.ctx); err != nil {
			return err
		}
		retire(c.pc)
		c.pc = nil
	}
	return nil
}

func (c *conn) connect(servers []wire.ICEServer) error {
	conf := webrtc.Configuration{Certificates: []webrtc.Certificate{c.cert}, ICEServers: iceServers(servers)}
	if c.relay() {
		conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(c.net.Settings())).NewPeerConnection(conf)
	if err != nil {
		return fmt.Errorf("dial: peer connection: %w", err)
	}
	c.pc = pc
	c.gather()
	pc.OnICECandidate(func(i *webrtc.ICECandidate) { c.onLocal(pc, i) })
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) { c.push(iceState(s)) })
	pc.SCTP().Transport().OnStateChange(func(s webrtc.DTLSTransportState) {
		switch s {
		case webrtc.DTLSTransportStateConnected:
			// The library calls this with the transport's lock held.
			go c.trusts(pc)
		case webrtc.DTLSTransportStateFailed:
			go c.dtlsFailed(pc)
		}
	})
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if !c.trusts(pc) {
			return
		}
		if dc.Label() != "http" || c.channel != nil {
			c.end(errProtocol)
			return
		}
		c.channel = dc
		dc.OnMessage(func(m webrtc.DataChannelMessage) { c.onFrame(m.Data) })
		dc.OnClose(func() { c.end(fmt.Errorf("%w: its channel closed", errPathLost)) })
	})
	return nil
}

func iceServers(servers []wire.ICEServer) []webrtc.ICEServer {
	var out []webrtc.ICEServer
	for _, s := range servers {
		out = append(out, webrtc.ICEServer{URLs: s.URLs, Username: s.Username, Credential: s.Credential})
	}
	return out
}

// trusts is whether the certificate met is the one the other machine signed, looked at apart from the
// library's own check of the offer.
func (c *conn) trusts(pc *webrtc.PeerConnection) bool {
	c.checked.Do(func() {
		if !protocol.CertificateFingerprint(pc.SCTP().Transport().GetRemoteCertificate()).Equal(c.far) {
			c.end(errCertificate)
			return
		}
		c.trusted = true
		c.send(&wire.PeerEstablished{Envelope: c.d.cfg.Envelope(), CID: c.cid})
	})
	return c.trusted
}

func (c *conn) dtlsFailed(pc *webrtc.PeerConnection) {
	if met := pc.SCTP().Transport().GetRemoteCertificate(); len(met) > 0 && !protocol.CertificateFingerprint(met).Equal(c.far) {
		c.end(errCertificate)
		return
	}
	c.end(fmt.Errorf("%w: DTLS failed", errPathLost))
}

// describe puts an offer in place and gives this side's answer to it.
func (c *conn) describe(offer string) (string, error) {
	if err := c.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return "", fmt.Errorf("dial: remote description: %w", err)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		return "", fmt.Errorf("dial: answer: %w", err)
	}
	if fp, err := protocol.ParseSDPFingerprint(answer.SDP); err != nil || !fp.Equal(c.own) {
		return "", errors.New("dial: the answer does not carry this connection's certificate")
	}
	if err := c.pc.SetLocalDescription(answer); err != nil {
		return "", fmt.Errorf("dial: local description: %w", err)
	}
	return answer.SDP, nil
}

// sendAnswer proves with the first answer which machine this is; a restart keeps both certificates.
func (c *conn) sendAnswer(sdp string, first bool) error {
	m := &wire.PeerAnswer{Envelope: c.d.cfg.Envelope(), CID: c.cid, SDP: sdp}
	if first {
		proof, err := protocol.PeerProof{CPOrigin: c.d.cfg.Origin, CID: c.cid, MachineID: c.rec.Machine, KeyVersion: c.rec.KeyVersion,
			RequesterMachine: c.d.cfg.Machine, RequesterKeyVersion: c.d.cfg.KeyVersion, RequesterKeyAlg: protocol.KeyAlgEd25519,
			RequesterKeyID: c.d.key, PermitHash: protocol.PermitHash([]byte(c.permit)), Grant: c.rec.ID, Resource: c.rec.Resource,
			Action: protocol.ActServiceConnect, HostFingerprint: c.far, RequesterFingerprint: c.own}.Encode()
		if err != nil {
			return err
		}
		m.Peer = &wire.PeerSignature{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(c.d.cfg.Key[:]),
			Sig: protocol.EncodeBase64URL(c.d.cfg.Sign(proof))}
	}
	c.answered = true
	if first && !c.relay() && offersRelay(c.servers) {
		c.stopDirect = c.d.cfg.Clock.AfterFunc(relayAfter, func() { c.d.late(c) })
	}
	c.send(m)
	c.iceMu.Lock()
	defer c.iceMu.Unlock()
	c.holding = false
	for _, candidate := range c.held {
		c.sendICE(candidate)
	}
	c.held = nil
	for _, candidate := range c.early {
		c.addICE(candidate)
	}
	c.early = nil
	return nil
}

func offersRelay(servers []wire.ICEServer) bool {
	return slices.ContainsFunc(servers, func(s wire.ICEServer) bool {
		return slices.ContainsFunc(s.URLs, func(u string) bool { return wire.RelayURLTier(u) != 0 })
	})
}

// gather starts a round of candidates.
func (c *conn) gather() {
	c.iceMu.Lock()
	defer c.iceMu.Unlock()
	c.gathering, c.holding, c.held, c.iceOut, c.gotRelay = c.pc, true, nil, 0, make(chan bool, 1)
}

func (c *conn) onLocal(pc *webrtc.PeerConnection, i *webrtc.ICECandidate) {
	c.iceMu.Lock()
	defer c.iceMu.Unlock()
	if pc != c.gathering {
		return
	}
	candidate, places := "", wire.MaxICEPerCID
	if i != nil {
		if c.relay() && i.Typ != webrtc.ICECandidateTypeRelay {
			return
		}
		candidate = "candidate:" + strings.TrimPrefix(i.ToJSON().Candidate, "candidate:")
		// The last place is for the end of the candidates.
		places--
		if i.Typ == webrtc.ICECandidateTypeHost {
			places = wire.MaxICEPerCID - wire.OtherICEPlaces
		}
	}
	if i == nil || i.Typ == webrtc.ICECandidateTypeRelay {
		select {
		case c.gotRelay <- i != nil:
		default:
		}
	}
	if c.iceOut >= places {
		return
	}
	c.iceOut++
	if c.holding {
		c.held = append(c.held, candidate)
		return
	}
	c.sendICE(candidate)
}

func (c *conn) sendICE(candidate string) {
	c.send(&wire.PeerICE{Envelope: c.d.cfg.Envelope(), CID: c.cid, Candidate: candidate})
}

func (c *conn) relayGathered() bool {
	t := time.NewTimer(wire.RelayFallbackAfter)
	defer t.Stop()
	select {
	case got := <-c.gotRelay:
		return got
	case <-t.C:
	case <-c.ctx.Done():
	}
	return false
}
