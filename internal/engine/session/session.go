package session

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"

	"github.com/pion/webrtc/v4"
	"golang.org/x/time/rate"

	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

type Session struct {
	DC      *webrtc.DataChannel
	Verbose bool

	handlers map[string]streamtype.StreamHandler

	// Runs on the data channel's receive path, so it must not block.
	Admit func(syn []byte) (streamtype.StreamHandler, *Refusal)

	// Terminal sessions get no Engine budget, so app traffic can never refuse a terminal's stream or
	// input; a resource open in many tabs can exhaust only itself.
	Resource *Budget
	Engine   *Budget
	Guest    []*Budget
	budget   *Budget

	mu          sync.Mutex
	connectPath string
	ready       bool
	// Later connects may change the path, never an established channel's transport semantics.
	negotiatedVersion int

	// HandleMessage never waits for a worker.
	streams map[uint32]*streamState
	closed  bool
	done    chan struct{}
	close   sync.Once

	// video and videoStarted are guarded by mu.
	video        VideoBridge
	videoStarted bool

	// Relayed says whether the connection goes through a relay now; its path can change.
	Relayed   func() bool
	relayPace *rate.Limiter

	sent   atomic.Uint64
	opened atomic.Bool

	sendFrame func(streamID uint32, flags uint16, payload []byte) error
}

func New(dc *webrtc.DataChannel, verbose bool, handlers ...streamtype.StreamHandler) *Session {
	s := &Session{
		DC:       dc,
		Verbose:  verbose,
		handlers: make(map[string]streamtype.StreamHandler, len(handlers)),
		streams:  make(map[uint32]*streamState),
		done:     make(chan struct{}),
		budget:   NewBudget(MaxStreams, MaxQueuedBytes),

		relayPace: rate.NewLimiter(RelayRate, RelayBurst),
	}
	s.sendFrame = s.dcSend
	for _, h := range handlers {
		s.handlers[h.Type()] = h
	}
	return s
}

func (s *Session) dcSend(streamID uint32, flags uint16, payload []byte) error {
	if err := protocol.ValidateFramePayload(payload); err != nil {
		return err
	}
	if s.DC == nil || s.DC.ReadyState() != webrtc.DataChannelStateOpen {
		return fmt.Errorf("data channel closed")
	}
	frame := protocol.BuildFrame(streamID, flags, payload)
	if err := s.DC.Send(frame); err != nil {
		return err
	}
	s.sent.Add(uint64(len(frame)))
	return nil
}

// Acknowledged is how many bytes the browser has acknowledged, and whether that is all. The channel
// counts a byte as buffered until then. It can be short of what was sent since, never over it.
func (s *Session) Acknowledged() (uint64, bool) {
	sent := s.sent.Load()
	buffered := s.DC.BufferedAmount()
	return sent - min(buffered, sent), buffered == 0
}

// Probe sends what the browser acknowledges and does not answer. A session.ping with an n would
// take the one answer that a restart waits for.
func (s *Session) Probe() {
	if s.opened.Load() {
		_ = s.SendControl([]byte(`{"type":"session.ping"}`))
	}
}

func (s *Session) HandleMessage(data []byte) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return
	}
	frame, err := protocol.ParseFrame(data)
	if err != nil {
		log.Printf("Failed to parse frame: %v", err)
		return
	}

	if frame.StreamID == 0 {
		s.handleControl(frame)
		return
	}

	s.handleStreamFrame(frame)
}

func (s *Session) handleStreamFrame(frame protocol.Frame) {
	// SECURITY: no application stream before connect has set up the handlers.
	s.mu.Lock()
	ready := s.ready
	st := s.streams[frame.StreamID]
	s.mu.Unlock()
	if !ready {
		if frame.IsSYN() {
			log.Printf("Rejecting SYN on stream %d: session not ready (auth bypass attempt?)", frame.StreamID)
			s.rejectStream(frame.StreamID, "unauthenticated", "session is not ready")
		}
		return
	}
	if !frame.IsSYN() {
		if st == nil {
			return
		}
		if err := st.enqueue(frame); err != nil {
			s.failStream(st, receiveErrorCode(err), err.Error(), true)
		}
		return
	}
	if st != nil {
		s.failStream(st, "duplicate_syn", "duplicate SYN", true)
		return
	}

	// Limits before admission, so a SYN over them costs no provider work or upstream connection.
	slots := budgets{session: s.budget, resource: s.Resource, engine: s.Engine, guest: s.Guest}
	if !slots.takeStream() {
		s.rejectStream(frame.StreamID, BusyCode, BusyMessage)
		return
	}
	handler, ok := s.dispatch(frame)
	if !ok {
		slots.giveStream()
		return
	}

	s.mu.Lock()
	if s.closed || s.streams[frame.StreamID] != nil {
		s.mu.Unlock()
		slots.giveStream()
		return
	}
	st = newStreamState(frame.StreamID, handler, s.negotiatedVersion >= 4)
	st.budgets = slots
	s.streams[frame.StreamID] = st
	s.mu.Unlock()
	if err := st.enqueue(frame); err != nil {
		s.failStream(st, receiveErrorCode(err), err.Error(), true)
		return
	}
	go s.runStream(st)
}

// A handler's Refusal resets with exactly its code and message, never handler_error and the error's text.
type Refusal struct{ Code, Message string }

func (r *Refusal) Error() string { return "stream refused: " + r.Code }

type Resetter interface {
	Reset(code, message string)
}

type Ender interface {
	End()
}

func (s *Session) dispatch(frame protocol.Frame) (streamtype.StreamHandler, bool) {
	if s.Admit != nil {
		handler, refusal := s.Admit(frame.Payload)
		if refusal != nil || handler == nil {
			if refusal == nil {
				refusal = &Refusal{Code: "internal", Message: "internal error"}
			}
			s.rejectStream(frame.StreamID, refusal.Code, refusal.Message)
			return nil, false
		}
		return handler, true
	}

	// An untyped SYN is "http", for the v2 wire format.
	var peek struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(frame.Payload, &peek)
	if peek.Type == "" {
		peek.Type = "http"
	}

	handler, ok := s.handlers[peek.Type]
	if !ok {
		log.Printf("No handler for stream type %q (stream %d)", peek.Type, frame.StreamID)
		s.rejectStream(frame.StreamID, "unsupported_stream", fmt.Sprintf("unsupported stream type: %s", peek.Type))
		return nil, false
	}
	return handler, true
}

func (s *Session) runStream(st *streamState) {
	stream := newStreamCtx(s, st)
	for {
		select {
		case <-s.done:
			return
		case <-st.done:
			return
		case queued := <-st.queue:
			frame := st.taken(queued)
			if st.isClosed() {
				st.dequeued(frame)
				return
			}
			err := s.processStreamFrame(st, stream, frame)
			st.dequeued(frame)
			if err != nil {
				var r *Refusal
				if errors.As(err, &r) {
					s.failStream(st, r.Code, r.Message, true)
					return
				}
				log.Printf("Handler error (stream %d, type %q): %v", st.id, st.handler.Type(), err)
				s.failStream(st, "handler_error", err.Error(), true)
				return
			}
		}
	}
}

func (s *Session) processStreamFrame(st *streamState, stream *streamCtx, frame protocol.Frame) error {
	if frame.IsSYN() {
		if err := st.handler.OnSYN(stream, frame.Payload, frame.IsFIN()); err != nil {
			return err
		}
		if frame.IsFIN() {
			s.markReceiveClosed(st)
		}
		return nil
	}

	if frame.IsFIN() {
		if frame.IsMORE() || st.fragmenting {
			return fmt.Errorf("FIN during fragmented message")
		}
		if err := st.handler.OnFIN(stream, frame.Payload); err != nil {
			return err
		}
		if err := s.consume(st, frame.FlowBytes()); err != nil {
			return fmt.Errorf("replenish receive window: %w", err)
		}
		s.markReceiveClosed(st)
		return nil
	}

	var err error
	if frame.IsMORE() || st.fragmenting {
		fragmentHandler, ok := st.handler.(streamtype.FragmentHandler)
		if !ok {
			return fmt.Errorf("stream type %q does not support fragmented messages", st.handler.Type())
		}
		err = fragmentHandler.OnFragment(stream, frame.Payload, frame.IsMORE())
		st.fragmenting = frame.IsMORE()
	} else {
		err = st.handler.OnDAT(stream, frame.Payload)
	}
	if err != nil {
		return err
	}
	if err := s.consume(st, frame.FlowBytes()); err != nil {
		return fmt.Errorf("replenish receive window: %w", err)
	}
	return nil
}

func (s *Session) sendStreamError(streamID uint32, message string) {
	errBody := map[string]interface{}{
		"status": 500,
		"headers": map[string]string{
			"Content-Type": "text/plain",
		},
	}
	meta, _ := json.Marshal(errBody)
	_ = s.sendFrame(streamID, protocol.FlagSYN, meta)
	_ = s.sendFrame(streamID, protocol.FlagDAT, []byte(message))
	_ = s.sendFrame(streamID, protocol.FlagFIN, nil)
}

type streamCtx struct {
	id      uint32
	session *Session
	// The stream itself, so that what acts on it once its id has been reused never touches the
	// stream that reused it.
	st *streamState
}

func newStreamCtx(s *Session, st *streamState) *streamCtx {
	return &streamCtx{id: st.id, session: s, st: st}
}

func (s *streamCtx) ID() uint32 { return s.id }
func (s *streamCtx) ConnectPath() string {
	s.session.mu.Lock()
	defer s.session.mu.Unlock()
	return s.session.connectPath
}

func (s *streamCtx) WriteSYN(payload []byte) error {
	return s.session.sendStreamFrame(s.id, protocol.FlagSYN, payload)
}
func (s *streamCtx) WriteDAT(payload []byte) error {
	return s.session.sendStreamFrame(s.id, protocol.FlagDAT, payload)
}
func (s *streamCtx) WriteFIN(payload []byte) error {
	return s.session.sendStreamFrame(s.id, protocol.FlagFIN, payload)
}
func (s *streamCtx) SendRaw(flags uint16, payload []byte) error {
	return s.session.sendStreamFrame(s.id, flags, payload)
}

func (s *streamCtx) Reset(code, message string) {
	s.session.mu.Lock()
	st := s.session.streams[s.id]
	s.session.mu.Unlock()
	if st != nil {
		s.session.failStream(st, code, message, true)
	}
}

// End says the stream has nothing more to carry: what it relayed has gone, or the peer has
// finished with it. From then on a write the peer's window cannot take at once resets the stream
// instead of waiting for credit, and the stream is over once the engine's FIN is sent, without
// waiting for the peer's.
func (s *streamCtx) End() { s.session.end(s.st) }

func (s *streamCtx) BufferedAmount() uint64 {
	if s.session.DC == nil {
		return 0
	}
	return s.session.DC.BufferedAmount()
}

var (
	_ streamtype.Stream = (*streamCtx)(nil)
	_ Resetter          = (*streamCtx)(nil)
	_ Ender             = (*streamCtx)(nil)
)
