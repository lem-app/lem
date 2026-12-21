// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A test double of the engine, NOT the engine: the permit is not verified (the fake control plane mints
// unsigned ones); permit verification is tested in internal/protocol.
package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const (
	flagSYN  = 0x0001
	flagMORE = 0x0002
	flagFIN  = 0x0004
	window   = 1 << 20
)

type machine struct {
	id   string
	priv ed25519.PrivateKey
}

func newMachine(id string) machine {
	seed := sha256.Sum256([]byte("lem-rt-device-" + id))
	return machine{id: id, priv: ed25519.NewKeyFromSeed(seed[:])}
}

func (m machine) pub() string {
	return base64.RawURLEncoding.EncodeToString(m.priv.Public().(ed25519.PublicKey))
}

type logs struct {
	mu    sync.Mutex
	lines map[string][]map[string]any
}

func (l *logs) add(kind string, v map[string]any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	v["at"] = time.Now().UnixMilli()
	l.lines[kind] = append(l.lines[kind], v)
}

func (l *logs) get(kind string) []map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]map[string]any{}, l.lines[kind]...)
}

var logbook = &logs{lines: map[string][]map[string]any{}}

type control struct {
	m    machine
	cfg  config
	mu   sync.Mutex
	ws   *websocket.Conn
	conn map[string]*session
}

type config struct {
	cpControl string
	cpOrigin  string
}

func (c *control) send(v map[string]any) {
	if _, ok := v["v"]; !ok {
		v["v"] = 1 // a message of a later version names its own (connection.disconnected: 5)
	}
	v["id"] = ulid()
	b, _ := json.Marshal(v)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ws != nil {
		_ = c.ws.WriteMessage(websocket.TextMessage, b)
	}
}

func (c *control) run() {
	for {
		ws, _, err := websocket.DefaultDialer.Dial(c.cfg.cpControl+"?machine="+c.m.id, nil)
		if err != nil {
			time.Sleep(time.Second)
			continue
		}
		c.mu.Lock()
		c.ws = ws
		c.mu.Unlock()
		c.send(map[string]any{"type": "hello", "engine_version": "fakehost", "proto": protoOf(c.m.id), "machine_id": c.m.id,
			"state_id": "AAAAAAAAAAAAAAAAAAAAAA", "inventory_seq": 0, "capabilities": []any{}})
		log.Printf("%s: control connected", c.m.id)
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				break
			}
			var msg map[string]any
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			c.handle(msg)
		}
		c.mu.Lock()
		c.ws = nil
		c.mu.Unlock()
		time.Sleep(time.Second)
	}
}

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }

func (c *control) handle(msg map[string]any) {
	cid := str(msg, "cid")
	switch str(msg, "type") {
	case "connection.request":
		go c.request(msg)
	case "connection.answer":
		if s := c.get(cid); s != nil {
			s.answer(str(msg, "sdp"))
		}
	case "connection.restart":
		if s := c.get(cid); s != nil {
			list, _ := msg["ice_servers"].([]any)
			go s.restart(list)
		} else {
			c.send(map[string]any{"type": "connection.error", "cid": cid, "code": "rejected", "reason": "lease"})
		}
	case "connection.ice":
		if s := c.get(cid); s != nil {
			s.remoteICE(str(msg, "candidate"))
		}
	case "roster.deliver":
		c.ackRoster(msg)
	case "policy.revoke":
		ids, _ := msg["permit_ids"].([]any)
		for _, id := range ids {
			for _, s := range c.all() {
				if s.claims.JTI == id {
					s.close("revoked")
				}
			}
		}
	}
}

func (c *control) get(cid string) *session {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn[cid]
}

func (c *control) all() []*session {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := []*session{}
	for _, s := range c.conn {
		out = append(out, s)
	}
	return out
}

type claims struct {
	Sub string `json:"sub"`
	JTI string `json:"jti"`
	CID string `json:"cid"`
	Res string `json:"res"`
	Act string `json:"act"`
	Trn string `json:"trn"`
	Cnf struct {
		X5t string `json:"x5t#S256"`
	} `json:"cnf"`
}

func (c *control) request(msg map[string]any) {
	cid := str(msg, "cid")
	permit := str(msg, "permit")
	reject := func(reason string) {
		c.send(map[string]any{"type": "connection.error", "cid": cid, "code": "rejected", "reason": reason})
	}
	parts := strings.Split(permit, ".")
	if len(parts) != 3 {
		reject("malformed")
		return
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	var cl claims
	if err != nil || json.Unmarshal(raw, &cl) != nil || cl.CID != cid {
		reject("binding")
		return
	}
	relay := cl.Trn == "relay" || str(msg, "transport") == "relay"
	var servers []webrtc.ICEServer
	if list, ok := msg["ice_servers"].([]any); ok {
		for _, x := range list {
			o, _ := x.(map[string]any)
			s := webrtc.ICEServer{Username: str(o, "username"), Credential: str(o, "credential")}
			if urls, ok := o["urls"].([]any); ok {
				for _, u := range urls {
					s.URLs = append(s.URLs, fmt.Sprint(u))
				}
			}
			servers = append(servers, s)
		}
	}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	cert, err := webrtc.GenerateCertificate(key)
	if err != nil {
		reject("lease")
		return
	}
	cfg := webrtc.Configuration{ICEServers: servers, Certificates: []webrtc.Certificate{*cert}}
	if relay {
		cfg.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	n, err := newCutNet()
	if err != nil {
		reject("lease")
		return
	}
	se := webrtc.SettingEngine{}
	se.SetNet(n)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(cfg)
	if err != nil {
		reject("lease")
		return
	}
	s := &session{c: c, cid: cid, pc: pc, claims: cl, relay: relay, permit: permit, streams: map[uint32]*stream{}}
	c.mu.Lock()
	c.conn[cid] = s
	c.mu.Unlock()
	s.start()
}

type session struct {
	c          *control
	cid        string
	pc         *webrtc.PeerConnection
	claims     claims
	relay      bool
	permit     string
	dc         *webrtc.DataChannel
	mu         sync.Mutex
	streams    map[uint32]*stream
	hello      bool
	closed     bool
	estab      bool
	restarting bool
	pingN      string
	saidDown   time.Time
	cred       credits
	// App streams the session holds, against the engine's per-session cap (busy.go).
	appStreams int
}

func (s *session) start() {
	m := s.c.m
	dc, err := s.pc.CreateDataChannel("lem", nil)
	if err != nil {
		s.close("failed")
		return
	}
	s.dc = dc
	s.pc.OnICECandidate(func(cand *webrtc.ICECandidate) {
		// pion's callbacks run in order, so delayed candidates stay in order.
		s.mu.Lock()
		late := s.restarting && lateICE.Load()
		s.mu.Unlock()
		if late {
			time.Sleep(lateICEDelay)
		}
		if cand == nil {
			s.c.send(map[string]any{"type": "connection.ice", "cid": s.cid, "candidate": ""})
			return
		}
		c := cand.ToJSON().Candidate
		if s.relay && !strings.Contains(c, " typ relay") {
			return
		}
		logbook.add("host-candidates", map[string]any{"machine": m.id, "cid": s.cid, "candidate": c})
		s.c.send(map[string]any{"type": "connection.ice", "cid": s.cid, "candidate": c})
	})
	s.pc.OnICEConnectionStateChange(func(st webrtc.ICEConnectionState) {
		if st == webrtc.ICEConnectionStateDisconnected {
			s.disconnected()
		}
	})
	s.pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		switch st {
		case webrtc.PeerConnectionStateConnected:
			// After a restart only the round trip says it is done, never the ICE state.
			s.mu.Lock()
			again := s.estab
			s.mu.Unlock()
			if again {
				return
			}
			// After DTLS the peer certificate is checked against the permit, independently of pion's own check.
			der := s.pc.SCTP().Transport().GetRemoteCertificate()
			sum := sha256.Sum256(der)
			if base64.RawURLEncoding.EncodeToString(sum[:]) != s.claims.Cnf.X5t {
				logbook.add("rejections", map[string]any{"machine": m.id, "cid": s.cid, "why": "peer certificate"})
				s.close("failed")
				return
			}
			s.mu.Lock()
			s.estab = true
			s.mu.Unlock()
			s.c.send(map[string]any{"type": "connection.established", "cid": s.cid})
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			s.close("peer")
		}
	})
	dc.OnOpen(func() {
		s.sendControl(map[string]any{"type": "session.hello", "cid": s.cid})
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) { s.frame(msg.Data) })
	dc.OnClose(func() { s.close("peer") })

	offer, err := s.pc.CreateOffer(nil)
	if err == nil {
		err = s.pc.SetLocalDescription(offer)
	}
	if err != nil {
		s.close("failed")
		return
	}
	sdp := s.pc.LocalDescription().SDP
	fpH, err := protocol.ParseSDPFingerprint(sdp)
	if err != nil {
		s.close("failed")
		return
	}
	hp, err := protocol.HostProof{
		CPOrigin: s.c.cfg.cpOrigin, CID: s.cid, MachineID: m.id, KeyVersion: 1,
		PermitHash: protocol.PermitHash([]byte(s.permit)), HostFingerprint: fpH,
		// The fake machine pins no roster: the head it names is the empty one, as a real engine's
		// before its first browser.
		RosterSeq: 0, RosterHash: [32]byte{},
	}.Encode()
	if err != nil {
		s.close("failed")
		return
	}
	sig := ed25519.Sign(m.priv, hp)
	s.c.send(map[string]any{
		"v": 8, "type": "connection.offer", "cid": s.cid, "sdp": sdp, "hp": base64.RawURLEncoding.EncodeToString(sig),
		"rs": 0, "rh": base64.RawURLEncoding.EncodeToString(make([]byte, 32)),
	})
}

func (s *session) answer(sdp string) {
	fp, err := protocol.ParseSDPFingerprint(sdp)
	if err != nil || fp.X5tS256() != s.claims.Cnf.X5t {
		logbook.add("rejections", map[string]any{"machine": s.c.m.id, "cid": s.cid, "why": "answer fingerprint"})
		s.c.send(map[string]any{"type": "connection.error", "cid": s.cid, "code": "rejected", "reason": "binding"})
		s.close("failed")
		return
	}
	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		s.close("failed")
		return
	}
	s.mu.Lock()
	restarting := s.restarting
	s.mu.Unlock()
	if restarting {
		s.restartAnswered()
	}
}

func (s *session) remoteICE(c string) {
	if c == "" {
		return
	}
	mid := "0"
	idx := uint16(0)
	logbook.add("browser-candidates", map[string]any{"machine": s.c.m.id, "cid": s.cid, "candidate": c})
	_ = s.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: c, SDPMid: &mid, SDPMLineIndex: &idx})
}

func (s *session) close(reason string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	_ = s.pc.Close()
	s.c.mu.Lock()
	delete(s.c.conn, s.cid)
	s.c.mu.Unlock()
	if s.estab {
		s.c.send(map[string]any{"type": "connection.closed", "cid": s.cid, "reason": reason})
	}
}

func frameBytes(id uint32, flags uint16, payload []byte) []byte {
	b := make([]byte, 8+len(payload))
	binary.LittleEndian.PutUint32(b[0:], id)
	binary.LittleEndian.PutUint16(b[4:], flags)
	binary.LittleEndian.PutUint16(b[6:], uint16(len(payload)))
	copy(b[8:], payload)
	return b
}

func (s *session) send(id uint32, flags uint16, payload []byte) {
	s.creditSent(id, flags, len(payload))
	if s.dc != nil {
		_ = s.dc.Send(frameBytes(id, flags, payload))
	}
}

func (s *session) sendControl(v map[string]any) {
	b, _ := json.Marshal(v)
	s.send(0, flagSYN, b)
}

func (s *session) sendControlFin(v map[string]any) {
	b, _ := json.Marshal(v)
	s.send(0, flagSYN|flagFIN, b)
}

func (s *session) sendBody(id uint32, body []byte, fin []byte) {
	for len(body) > 0 {
		n := min(len(body), 16384)
		s.send(id, 0, body[:n])
		body = body[n:]
	}
	s.send(id, flagFIN, fin)
}

type stream struct {
	kind     string
	syn      map[string]any
	body     bytes.Buffer
	received int
	acked    int
	rx       []byte
	view     bool
	sink     bool
	shared   bool
}

func (s *session) frame(b []byte) {
	if len(b) < 8 {
		return
	}
	id := binary.LittleEndian.Uint32(b[0:])
	flags := binary.LittleEndian.Uint16(b[4:])
	n := int(binary.LittleEndian.Uint16(b[6:]))
	// As the engine: a frame whose length field is not its payload's length is dropped whole, so
	// a sender that wrapped the field loses the frame here as it would there.
	if 8+n != len(b) {
		logbook.add("dropped", map[string]any{"machine": s.c.m.id, "cid": s.cid, "stream": id, "said": n, "had": len(b) - 8})
		return
	}
	payload := b[8 : 8+n]
	if id == 0 {
		var msg map[string]any
		if json.Unmarshal(payload, &msg) != nil {
			return
		}
		if str(msg, "type") == "connect" {
			s.sendControl(map[string]any{"type": "ready", "negotiated_version": 4})
		}
		if str(msg, "type") == "session.pong" {
			s.pong(str(msg, "n"))
		}
		if str(msg, "type") == "window_update" {
			sid, _ := msg["stream_id"].(float64)
			max, _ := msg["max_bytes"].(float64)
			s.windowUpdate(uint32(sid), int(max))
		}
		return
	}
	s.mu.Lock()
	st := s.streams[id]
	if st == nil && flags&flagSYN != 0 {
		var syn map[string]any
		if json.Unmarshal(payload, &syn) != nil {
			s.mu.Unlock()
			return
		}
		st = &stream{kind: str(syn, "type"), syn: syn}
		s.streams[id] = st
		s.mu.Unlock()
		s.open(id, st, flags&flagFIN != 0)
		return
	}
	s.mu.Unlock()
	if st == nil {
		return
	}
	st.received += len(payload)
	if st.received-st.acked >= window/2 {
		st.acked = st.received
		s.sendControl(map[string]any{"type": "window_update", "stream_id": id, "max_bytes": st.received + window})
	}
	switch st.kind {
	case "http":
		st.body.Write(payload)
		if flags&flagFIN != 0 {
			s.serveHTTP(id, st)
		}
	case "websocket":
		s.wsData(id, st, flags, payload)
	case "file":
		s.fileData(id, st, flags, payload)
	case "agent":
		s.agentData(st, flags, payload)
	case "terminal":
		if st.view {
			if flags&flagFIN == 0 && len(payload) > 0 {
				s.viewData(id, st, payload)
			}
			return
		}
		if st.shared {
			if flags&flagFIN == 0 {
				s.followData(id, payload)
			}
			return
		}
		s.termData(id, st, flags, payload)
	}
}

// Every SYN is logged first, admitted or not.
func (s *session) open(id uint32, st *stream, fin bool) {
	res := str(st.syn, "resource")
	headers, _ := st.syn["headers"].(map[string]any)
	sent := map[string]any{}
	for k, v := range headers {
		sent[k] = v
	}
	line := map[string]any{"machine": s.c.m.id, "cid": s.cid, "type": st.kind, "resource": res,
		"pathname": str(st.syn, "pathname"), "method": str(st.syn, "method"), "headers": sent, "permit_res": s.claims.Res,
		"cols": st.syn["cols"], "rows": st.syn["rows"], "mode": st.syn["mode"]}
	if v, ok := st.syn["copy"]; ok {
		line["copy"] = v
	}
	if v, ok := st.syn["frames"]; ok {
		line["frames"] = v
	}
	if v, ok := st.syn["follow"]; ok {
		line["follow"] = v
	}
	logbook.add("syn", line)
	ok := res == s.claims.Res
	switch st.kind {
	case "http", "websocket":
		ok = ok && strings.HasPrefix(res, "app_") && s.claims.Act == "app.open"
	case "terminal", "file", "folder", "read", "list", "agent", "agent-setup":
		ok = ok && strings.HasPrefix(res, "trm_") && s.claims.Act == "terminal.attach"
	default:
		ok = false
	}
	if !ok {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
	switch st.kind {
	case "file", "folder":
		s.openFile(id, st, fin)
	case "read":
		s.openRead(id, st)
	case "list":
		s.openList(id, st)
	case "agent":
		s.openAgent(id, st)
	case "agent-setup":
		s.openSetup(id, st)
	case "http":
		if !s.admitApp(id) {
			return
		}
		if fin {
			s.serveHTTP(id, st)
		}
	case "websocket":
		if !s.originAllowed(headers, true) {
			s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "origin"})
			return
		}
		proto := ""
		if p := fmt.Sprint(headers["sec-websocket-protocol"]); headers != nil && strings.Contains(p, "chat.v1") {
			proto = "chat.v1"
		}
		b, _ := json.Marshal(map[string]any{"protocol": proto})
		s.send(id, flagSYN, b)
	case "terminal":
		if str(st.syn, "mode") == "view" {
			s.mu.Lock()
			st.view = true
			s.mu.Unlock()
			s.openView(id, st)
			return
		}
		if followOn.Load() {
			s.mu.Lock()
			st.shared = true
			s.mu.Unlock()
			s.openFollow(id, st)
			return
		}
		if snapshotOn.Load() {
			termOpened(s, id, res)
			// The page's colours asked for, as the engine asks an owner's snapshot stream.
			s.openSnapshot(id, `{"snapshot":true,"copy":true,"colours":true}`)
			return
		}
		// A frame that asks for frames gets them, as an engine with the row stream sends them.
		if ask, _ := st.syn["frames"].(map[string]any); ask != nil {
			cols, _ := st.syn["cols"].(float64)
			rows, _ := st.syn["rows"].(float64)
			from, _ := ask["from"].(map[string]any)
			epoch, _ := from["epoch"].(string)
			if s.openFrames(id, int(cols), int(rows), epoch) {
				// Program copy as the same engine's byte stream says it (beta's reply has none).
				// The page's colours asked for, as the engine asks an owner's stream.
				reply := `{"frames":{"v":1},"colours":true}`
				if s.c.m.id == "m_01JDX5Q0Z8K3M4N5P6R7S8T9MA" {
					reply = `{"frames":{"v":1},"colours":true,"copy":true,"files":true,"folder_checked":true,"read":true,"list":true}`
				}
				s.send(id, flagSYN, withSetup(withAgent([]byte(reply))))
				termOpened(s, id, res)
				s.termWrite(id, fmt.Sprintf("lem-rt shell %s on %s\r\n$ ", res, s.c.m.id))
				return
			}
		}
		// beta's SYN reply is empty, as v0.1.3's and v0.1.4's are, so the frame goes by the engine's version.
		var reply []byte
		if s.c.m.id == "m_01JDX5Q0Z8K3M4N5P6R7S8T9MA" {
			reply = []byte(`{"scroll":true,"history":true,"copy":true,"files":true,"folder_checked":true,"read":true,"list":true}`)
		}
		s.send(id, flagSYN, withSetup(withAgent(reply)))
		termOpened(s, id, res)
		s.termWrite(id, fmt.Sprintf("lem-rt shell %s on %s\r\n$ ", res, s.c.m.id))
	}
}

// As the engine answers a delivered roster: the head of the chain, signed by this machine's key.
// The fake holds no roster of its own, so the head is the delivered chain's, verified as a chain.
func (c *control) ackRoster(msg map[string]any) {
	list, _ := msg["rc"].([]any)
	raws := make([]json.RawMessage, 0, len(list))
	for _, e := range list {
		s, _ := e.(string)
		raws = append(raws, json.RawMessage(s))
	}
	chain, err := protocol.ParseRoster(raws)
	if err != nil {
		return
	}
	head, err := protocol.VerifyRoster(chain)
	if err != nil {
		return
	}
	m, err := protocol.RosterAckMessage(c.m.id, 1, 0, head)
	if err != nil {
		return
	}
	c.send(map[string]any{"v": 10, "type": "roster.ack", "rs": head.Seq,
		"rh": base64.RawURLEncoding.EncodeToString(head.Hash[:]), "kv": 1, "pn": 0,
		"sig": base64.RawURLEncoding.EncodeToString(ed25519.Sign(c.m.priv, m))})
}
