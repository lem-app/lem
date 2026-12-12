// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package main

// The ICE restart (ADR-0017), as the engine does it
// (internal/engine/host/restart.go): control connection.restart (v5) on an
// established connection restarts its ICE with the fresh servers, the same
// certificate and transport policy, a new offer with the same fp_H and a
// fresh HP; the answer's fp_B must be cnf; then stream-0 session.ping, and
// connection.established only once its session.pong comes back with the
// same n. Machine alpha speaks control versions 1-5; beta speaks 1 only, as
// an engine from before the restart (v0.1.10 and earlier speak up to 4),
// which the fake CP then refuses a restart for, as the CP does.
//
// Test API (:8091/restart):
//   ?do=disconnected  every established connection says connection.disconnected
//                     (ADR-0017 §2 trigger c), as the engine does on ICE disconnected
//   ?do=cut           a path cut (cut.go): every UDP socket of the fake's ICE
//                     open now goes silent both ways, for good; an
//                     established connection's ICE goes disconnected and
//                     says so (connection.disconnected), and only a restart,
//                     which gathers anew, brings a path back
//   ?ice=late         a restart round's candidates are sent lateICEDelay
//                     after they were gathered (?ice=now after): they reach a
//                     frame after the restart's offer is in place
//   ?pong=ignore      session.pong is not taken: no restart is ever
//                     established (the frame's DTLS gone, Firefox's case)
//   ?pong=take        back to taking it
//   ?offer=other-fp   a restart's offer names another certificate's fp_H,
//                     with a genuine HP over it: the host's own key, another
//                     identity (ADR-0017 R1: refused however well signed)
//   ?offer=same       back to the connection's own

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/pion/webrtc/v4"
)

const alphaID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MA"

// lateICEDelay is how late ?ice=late sends a restart round's candidates.
const lateICEDelay = 800 * time.Millisecond

// protoOf is the control versions a machine's fake engine speaks.
func protoOf(machineID string) []int {
	if machineID == alphaID {
		return []int{1, 2, 3, 4, 5}
	}
	return []int{1}
}

var (
	ignorePong atomic.Bool
	otherFp    atomic.Bool
	lateICE    atomic.Bool
	controlsMu sync.Mutex
	controls   []*control
)

func addControl(c *control) {
	controlsMu.Lock()
	defer controlsMu.Unlock()
	controls = append(controls, c)
}

func restartAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	switch {
	case q.Get("do") == "disconnected":
		controlsMu.Lock()
		cs := append([]*control{}, controls...)
		controlsMu.Unlock()
		for _, c := range cs {
			for _, s := range c.all() {
				s.mu.Lock()
				ok := s.estab && !s.closed && !s.restarting
				s.mu.Unlock()
				if ok {
					c.send(map[string]any{"v": 5, "type": "connection.disconnected", "cid": s.cid})
				}
			}
		}
	case q.Get("do") == "cut":
		cutPath()
		logbook.add("restarts", map[string]any{"phase": "cut"})
	case q.Get("ice") == "late":
		lateICE.Store(true)
	case q.Get("ice") == "now":
		lateICE.Store(false)
	case q.Get("pong") == "ignore":
		ignorePong.Store(true)
	case q.Get("pong") == "take":
		ignorePong.Store(false)
	case q.Get("offer") == "other-fp":
		otherFp.Store(true)
	case q.Get("offer") == "same":
		otherFp.Store(false)
	default:
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// restart is connection.restart: only an established connection with no
// restart in flight (the engine's refusal ends the connection).
func (s *session) restart(list []any) {
	s.mu.Lock()
	ok := s.estab && !s.closed && !s.restarting
	if ok {
		s.restarting, s.pingN = true, ""
	}
	s.mu.Unlock()
	if !ok {
		logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "refused"})
		s.close("failed")
		return
	}
	conf := s.pc.GetConfiguration()
	conf.ICEServers = iceServers(list)
	if s.relay {
		conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	if err := s.pc.SetConfiguration(conf); err != nil {
		s.close("failed")
		return
	}
	offer, err := s.pc.CreateOffer(&webrtc.OfferOptions{ICERestart: true})
	if err == nil {
		err = s.pc.SetLocalDescription(offer)
	}
	if err != nil {
		s.close("failed")
		return
	}
	sdp := s.pc.LocalDescription().SDP
	if otherFp.Load() {
		var b [32]byte
		_, _ = rand.Read(b[:])
		hex := make([]string, len(b))
		for i, x := range b {
			hex[i] = fmt.Sprintf("%02X", x)
		}
		sdp = fpLine.ReplaceAllString(sdp, "a=fingerprint:sha-256 "+strings.Join(hex, ":"))
	}
	logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "offer"})
	s.sendOffer(sdp)
}

var fpLine = regexp.MustCompile(`a=fingerprint:sha-256 [0-9A-Fa-f:]+`)

// sendOffer sends an offer with a fresh HP over its fp_H.
func (s *session) sendOffer(sdp string) {
	m := s.c.m
	fpH, err := protocol.ParseSDPFingerprint(sdp)
	if err != nil {
		s.close("failed")
		return
	}
	hp, err := protocol.HostProof{
		CPOrigin: s.c.cfg.cpOrigin, CID: s.cid, MachineID: m.id, KeyVersion: 1,
		PermitHash: protocol.PermitHash([]byte(s.permit)), HostFingerprint: fpH,
	}.Encode()
	if err != nil {
		s.close("failed")
		return
	}
	sig := ed25519.Sign(m.priv, hp)
	s.c.send(map[string]any{"type": "connection.offer", "cid": s.cid, "sdp": sdp, "hp": base64.RawURLEncoding.EncodeToString(sig)})
}

// restartAnswered is the restart's answer, taken (fp_B is cnf, checked by
// answer): the round trip's ping goes, and SCTP carries it once a path does.
func (s *session) restartAnswered() {
	var b [16]byte
	_, _ = rand.Read(b[:])
	n := base64.RawURLEncoding.EncodeToString(b[:])
	s.mu.Lock()
	s.pingN = n
	s.mu.Unlock()
	logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "answer"})
	s.sendControlFin(map[string]any{"type": "session.ping", "n": n})
}

// pong is a stream-0 session.pong: the restart is established when it
// echoes the ping, and the peer's certificate is still cnf.
func (s *session) pong(n string) {
	if ignorePong.Load() {
		logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "pong-ignored"})
		return
	}
	s.mu.Lock()
	ok := s.restarting && s.pingN != "" && n == s.pingN
	if ok {
		s.restarting, s.pingN = false, ""
	}
	s.mu.Unlock()
	if !ok {
		return
	}
	der := s.pc.SCTP().Transport().GetRemoteCertificate()
	sum := sha256.Sum256(der)
	if base64.RawURLEncoding.EncodeToString(sum[:]) != s.claims.Cnf.X5t {
		s.close("failed")
		return
	}
	logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "established"})
	s.c.send(map[string]any{"type": "connection.established", "cid": s.cid})
}

// iceServers is a control message's ice_servers.
func iceServers(list []any) []webrtc.ICEServer {
	var out []webrtc.ICEServer
	for _, x := range list {
		o, _ := x.(map[string]any)
		srv := webrtc.ICEServer{Username: str(o, "username"), Credential: str(o, "credential")}
		if urls, ok := o["urls"].([]any); ok {
			for _, u := range urls {
				if v, ok := u.(string); ok && strings.TrimSpace(v) != "" {
					srv.URLs = append(srv.URLs, v)
				}
			}
		}
		out = append(out, srv)
	}
	return out
}

// disconnected is the engine's connection.disconnected: an established
// connection's ICE went disconnected, on an engine at control version 5,
// at most once in 5 s, never during a restart.
func (s *session) disconnected() {
	s.mu.Lock()
	ok := s.estab && !s.closed && !s.restarting && time.Since(s.saidDown) >= 5*time.Second
	if ok {
		s.saidDown = time.Now()
	}
	s.mu.Unlock()
	if !ok || !slices.Contains(protoOf(s.c.m.id), 5) {
		return
	}
	logbook.add("restarts", map[string]any{"machine": s.c.m.id, "cid": s.cid, "phase": "disconnected"})
	s.c.send(map[string]any{"v": 5, "type": "connection.disconnected", "cid": s.cid})
}
