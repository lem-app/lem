package session

import (
	"encoding/json"

	"github.com/lem-app/lem/internal/engine/protocol"
)

type VideoBridge interface {
	Start(onOffer func(sdp string), onCandidate func(map[string]interface{}))
	Answer(sdp string)
	Candidate(cand map[string]interface{})
	Close()
}

// Call before the data channel opens.
func (s *Session) SetVideoBridge(v VideoBridge) {
	s.mu.Lock()
	s.video = v
	s.mu.Unlock()
}

func (s *Session) startVideo(v VideoBridge) {
	v.Start(
		func(sdp string) {
			m, _ := json.Marshal(map[string]string{"type": "video_offer", "sdp": sdp})
			_ = s.sendFrame(0, protocol.FlagSYN, m)
		},
		func(cand map[string]interface{}) {
			m, _ := json.Marshal(map[string]interface{}{"type": "video_candidate", "candidate": cand})
			_ = s.sendFrame(0, protocol.FlagSYN, m)
		},
	)
}
