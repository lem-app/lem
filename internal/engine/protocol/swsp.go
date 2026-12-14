package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
)

const (
	FlagSYN  = 0x0001
	FlagFIN  = 0x0004
	FlagDAT  = 0x0000
	FlagMORE = 0x0002

	MaxChunkSize = 32768 // frame stays under the 64KB SCTP limit
	HeaderSize   = 8

	// Independent of SWSPVersion, the data-channel wire protocol.
	ProtocolVersion = 3

	SWSPVersion = 4

	// The update threshold sits below the window so a sender continues while the next grant
	// is in flight. The frame limit bounds empty frames, which consume no byte credit.
	InitialStreamWindow         = 1 << 20
	StreamWindowUpdateThreshold = InitialStreamWindow / 2
	MaxQueuedStreamFrames       = 256

	ControlWindowUpdate = "window_update"
	ControlStreamReset  = "stream_reset"
)

// Empty access keeps the behavior of a listener with one undifferentiated credential.
type Access string

const (
	AccessDefault Access = ""
	AccessControl Access = "control"
	AccessView    Access = "view"
)

// Monotonic, so stale or duplicate updates are harmless.
type WindowUpdate struct {
	Type     string `json:"type"`
	StreamID uint32 `json:"stream_id"`
	MaxBytes uint64 `json:"max_bytes"`
}

type StreamReset struct {
	Type     string `json:"type"`
	StreamID uint32 `json:"stream_id"`
	Code     string `json:"code,omitempty"`
	Message  string `json:"message,omitempty"`
}

type Frame struct {
	StreamID uint32
	Flags    uint16
	Payload  []byte
}

// v2 clients omit Type; a missing type is "http".
type Request struct {
	Type          string            `json:"type,omitempty"`
	Method        string            `json:"method"`
	Pathname      string            `json:"pathname"`
	ContentType   string            `json:"contentType,omitempty"`
	ContentLength int               `json:"contentLength,omitempty"`
	Headers       map[string]string `json:"headers,omitempty"`
}

type Response struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
}

type FileOp struct {
	Type      string  `json:"type"`
	Op        string  `json:"op"`
	Path      string  `json:"path"`
	Size      int64   `json:"size,omitempty"`
	Overwrite bool    `json:"overwrite,omitempty"`
	Range     []int64 `json:"range,omitempty"` // for get: [start, end], end inclusive
}

type TCPOpen struct {
	Type string `json:"type"`
	Host string `json:"host"`
	Port int    `json:"port"`
}

func ParseFrame(data []byte) (Frame, error) {
	if len(data) < HeaderSize {
		return Frame{}, fmt.Errorf("frame too short: %d bytes", len(data))
	}

	streamID := binary.LittleEndian.Uint32(data[0:4])
	flags := binary.LittleEndian.Uint16(data[4:6])
	length := binary.LittleEndian.Uint16(data[6:8])

	if len(data) != HeaderSize+int(length) {
		return Frame{}, fmt.Errorf("frame length mismatch: expected %d payload bytes, got %d", length, len(data)-HeaderSize)
	}

	payload := make([]byte, length)
	copy(payload, data[HeaderSize:HeaderSize+int(length)])

	return Frame{
		StreamID: streamID,
		Flags:    flags,
		Payload:  payload,
	}, nil
}

func ValidateFramePayload(payload []byte) error {
	if len(payload) > MaxChunkSize {
		return fmt.Errorf("frame payload too large: %d bytes (max %d)", len(payload), MaxChunkSize)
	}
	return nil
}

func BuildFrame(streamID uint32, flags uint16, payload []byte) []byte {
	buf := make([]byte, HeaderSize+len(payload))
	binary.LittleEndian.PutUint32(buf[0:4], streamID)
	binary.LittleEndian.PutUint16(buf[4:6], flags)
	binary.LittleEndian.PutUint16(buf[6:8], uint16(len(payload)))
	copy(buf[HeaderSize:], payload)
	return buf
}

func (f Frame) IsSYN() bool { return f.Flags&FlagSYN != 0 }

func (f Frame) IsFIN() bool { return f.Flags&FlagFIN != 0 }

func (f Frame) IsMORE() bool { return f.Flags&FlagMORE != 0 }

// SYN metadata and empty FIN frames need no credit, so setup and teardown cannot deadlock.
func (f Frame) FlowBytes() uint64 {
	if f.IsSYN() {
		return 0
	}
	return uint64(len(f.Payload))
}

// A missing version is the legacy v2 wire format.
func NegotiateSWSPVersion(peerVersion int) int {
	if peerVersion <= 0 {
		return 2
	}
	if peerVersion > SWSPVersion {
		return SWSPVersion
	}
	return peerVersion
}

func (f Frame) ParseRequest() (Request, error) {
	return ParseRequest(f.Payload)
}

func ParseRequest(payload []byte) (Request, error) {
	var req Request
	if err := json.Unmarshal(payload, &req); err != nil {
		return req, fmt.Errorf("parse request: %w", err)
	}
	return req, nil
}
