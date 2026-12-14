package session

import (
	"encoding/json"
	"log"
	"sort"
	"time"

	"github.com/lem-app/lem/internal/engine/protocol"
)

// Paces PIN brute force: with maxAuthFails an attacker gets 3 tries, 2 s apart, per handshake.
const pinFailDelay = 2 * time.Second

const maxAuthFails = 3

func (s *Session) handleControl(frame protocol.Frame) {
	if !frame.IsSYN() {
		return
	}

	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(frame.Payload, &envelope); err != nil {
		return
	}

	switch envelope.Type {
	case protocol.ControlWindowUpdate:
		var update protocol.WindowUpdate
		if err := json.Unmarshal(frame.Payload, &update); err != nil {
			s.resetMalformedControl(frame.Payload, err)
			return
		}
		s.applyWindowUpdate(update)
		return
	case protocol.ControlStreamReset:
		var reset protocol.StreamReset
		if err := json.Unmarshal(frame.Payload, &reset); err != nil {
			s.resetMalformedControl(frame.Payload, err)
			return
		}
		s.applyStreamReset(reset)
		return
	}

	var msg struct {
		Path      string                 `json:"path"`
		PIN       string                 `json:"pin"`
		Version   int                    `json:"version"`
		SDP       string                 `json:"sdp"`
		Candidate map[string]interface{} `json:"candidate"`
	}
	if err := json.Unmarshal(frame.Payload, &msg); err != nil {
		return
	}

	switch envelope.Type {
	case "connect":
		s.handleConnect(msg.Path, msg.Version)
	case "auth":
		s.handleAuth(msg.PIN)
	case "video_answer":
		s.mu.Lock()
		v := s.video
		s.mu.Unlock()
		if v != nil {
			v.Answer(msg.SDP)
		}
	case "video_candidate":
		s.mu.Lock()
		v := s.video
		s.mu.Unlock()
		if v != nil {
			v.Candidate(msg.Candidate)
		}
	}
}

func (s *Session) handleConnect(path string, peerVersion int) {
	if path == "" {
		path = "/"
	}

	s.mu.Lock()
	s.connectPath = path
	s.mu.Unlock()

	// Changing flow control while streams are live would make byte accounting ambiguous.
	s.mu.Lock()
	if s.negotiatedVersion == 0 {
		s.negotiatedVersion = protocol.NegotiateSWSPVersion(peerVersion)
	}
	s.mu.Unlock()

	// The PIN gate comes before handler setup, which is not passive: the HTTP proxy dials and
	// probes its target, so a code-holder without the PIN could port-scan the listener's network.
	if s.PIN.Required() {
		log.Printf("PIN required for connection")
		authReq, _ := json.Marshal(map[string]string{"type": "auth_required"})
		_ = s.sendFrame(0, protocol.FlagSYN, authReq)
		return
	}

	if !s.notifyHandlers(path) {
		return
	}

	s.mu.Lock()
	s.authenticated = true
	s.ready = true
	s.mu.Unlock()
	s.markReady()
	s.sendReady()
}

// Called only after authentication: setup dials the target.
func (s *Session) notifyHandlers(path string) bool {
	for _, h := range s.handlers {
		if err := h.OnConnect(path); err != nil {
			log.Printf("Handler %q OnConnect rejected connect: %v", h.Type(), err)
			s.sendControlError(err.Error())
			return false
		}
	}
	return true
}

func (s *Session) handleAuth(pin string) {
	if !s.PIN.Required() {
		return
	}
	if s.PIN.Verify(pin) {
		log.Printf("PIN auth succeeded")
		s.mu.Lock()
		path := s.connectPath
		s.mu.Unlock()
		if path == "" {
			path = "/"
		}
		// Deferred until auth so an unauthenticated peer cannot make the listener dial anything.
		if !s.notifyHandlers(path) {
			return
		}
		s.mu.Lock()
		s.authenticated = true
		s.ready = true
		s.mu.Unlock()
		s.markReady()
		result, _ := json.Marshal(map[string]interface{}{"type": "auth_result", "success": true})
		_ = s.sendFrame(0, protocol.FlagSYN|protocol.FlagFIN, result)
		// The client waits for ready after auth_result; without it the handshake hangs.
		s.sendReady()
		return
	}
	s.mu.Lock()
	s.authFails++
	fails := s.authFails
	s.mu.Unlock()
	log.Printf("PIN auth failed (%d/%d)", fails, maxAuthFails)
	time.Sleep(pinFailDelay)
	result, _ := json.Marshal(map[string]interface{}{"type": "auth_result", "success": false})
	_ = s.sendFrame(0, protocol.FlagSYN|protocol.FlagFIN, result)
	if fails >= maxAuthFails {
		log.Printf("Too many failed PIN attempts — closing data channel")
		// Further guesses need a new WebRTC handshake.
		if s.DC != nil {
			_ = s.DC.Close()
		}
	}
}

func (s *Session) markReady() {
	if s.OnReady != nil {
		s.OnReady()
	}
}

func (s *Session) sendReady() {
	// Sorted for stable wire output.
	caps := make([]string, 0, len(s.handlers))
	for t := range s.handlers {
		caps = append(caps, t)
	}
	sort.Strings(caps)

	// target-prefix: the first fragment segment is a LAN target, which isolates cookies between
	// LAN hosts reached through the same UID.
	s.mu.Lock()
	negotiatedVersion := s.negotiatedVersion
	s.mu.Unlock()
	readyMsg := map[string]interface{}{
		"type":               "ready",
		"server_version":     protocol.SWSPVersion,
		"negotiated_version": negotiatedVersion,
		"caps":               caps,
		"routing":            "target-prefix",
	}
	// Only present when a per-peer role was granted; old clients ignore it.
	if s.Access != "" {
		readyMsg["access"] = s.Access
	}
	ready, _ := json.Marshal(readyMsg)
	_ = s.sendFrame(0, protocol.FlagSYN|protocol.FlagFIN, ready)

	s.mu.Lock()
	v := s.video
	start := v != nil && !s.videoStarted
	if start {
		s.videoStarted = true
	}
	s.mu.Unlock()
	if start {
		go s.startVideo(v)
	}
}

func (s *Session) SendError(message string) { s.sendControlError(message) }

func (s *Session) SendControl(payload []byte) error {
	return s.sendFrame(0, protocol.FlagSYN|protocol.FlagFIN, payload)
}

const goodbyeGrace = 2 * time.Second

// Ending the session must be immediate, as it stops a peer whose access was withdrawn; the
// message needs time to leave. Pair it with WaitDrained before closing the connection.
func (s *Session) Goodbye(reason string) {
	s.SendError(reason)
	s.Close()
}

// Closing straight after a send discards what is queued, and the peer reconnects without the
// reason. An empty buffer means only that pion handed the frame to SCTP: no delivery signal.
func (s *Session) WaitDrained() {
	deadline := time.Now().Add(goodbyeGrace)
	for time.Now().Before(deadline) {
		if s.DC == nil || s.DC.BufferedAmount() == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(250 * time.Millisecond)
}

func (s *Session) sendControlError(message string) {
	errMsg, _ := json.Marshal(map[string]string{
		"type":    "error",
		"message": message,
	})
	_ = s.sendFrame(0, protocol.FlagSYN|protocol.FlagFIN, errMsg)
}
