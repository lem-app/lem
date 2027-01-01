package session

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

var (
	errStreamClosed   = errors.New("stream closed")
	errStreamFinished = errors.New("stream direction already finished")
	errNoCredit       = errors.New("stream ended with its peer's window full")
)

type streamReceiveError struct {
	code    string
	message string
}

func (e *streamReceiveError) Error() string { return e.message }

func receiveErrorCode(err error) string {
	var receiveErr *streamReceiveError
	if errors.As(err, &receiveErr) {
		return receiveErr.code
	}
	return "receive_overflow"
}

// Its queue is never written with a blocking send.
type streamState struct {
	id      uint32
	handler streamtype.StreamHandler
	flow    bool
	queue   chan *protocol.Frame
	joins   bool // its handler is a streamtype.ByteStream
	done    chan struct{}
	stop    sync.Once

	mu               sync.Mutex
	closed           bool
	last             *protocol.Frame // the last in queue, where a DAT may join it
	queuedBytes      int
	queuedFrames     int
	received         uint64
	consumed         uint64
	advertised       uint64
	lastUpdate       uint64
	sent             uint64
	sendMax          uint64
	sendWake         chan struct{}
	receiveFIN       bool
	receiveQueuedFIN bool
	sendFIN          bool
	// Set by end: what the stream carried has gone, so the peer decides nothing more of how
	// long it lasts.
	ending bool

	budgets budgets

	fragmenting bool
	writeMu     sync.Mutex
}

func newStreamState(id uint32, handler streamtype.StreamHandler, flow bool) *streamState {
	_, joins := handler.(streamtype.ByteStream)
	st := &streamState{
		joins:    joins,
		id:       id,
		handler:  handler,
		flow:     flow,
		queue:    make(chan *protocol.Frame, protocol.MaxQueuedStreamFrames),
		done:     make(chan struct{}),
		sendWake: make(chan struct{}),
	}
	if flow {
		st.advertised = protocol.InitialStreamWindow
		st.sendMax = protocol.InitialStreamWindow
	}
	return st
}

func (st *streamState) enqueue(frame protocol.Frame) error {
	bytes := len(frame.Payload)
	flowBytes := frame.FlowBytes()

	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closed {
		return errStreamClosed
	}
	if st.receiveQueuedFIN {
		return &streamReceiveError{
			code:    "protocol_error",
			message: fmt.Sprintf("stream %d received data after FIN", st.id),
		}
	}
	if st.flow && flowBytes > 0 {
		if st.received > st.advertised || flowBytes > st.advertised-st.received {
			return &streamReceiveError{
				code:    "flow_control_violation",
				message: fmt.Sprintf("stream %d exceeded receive window", st.id),
			}
		}
	}
	plain := st.joins && !frame.IsSYN() && !frame.IsFIN() && !frame.IsMORE()
	join := plain && st.last != nil && len(st.last.Payload)+bytes <= protocol.MaxChunkSize
	// With flow control the window above bounds what waits. The queue also holds the SYN, which no window
	// counts, and the frame at the handler, whose credit the peer may have back already.
	if !join && st.queuedFrames >= protocol.MaxQueuedStreamFrames ||
		!st.flow && bytes > protocol.InitialStreamWindow-st.queuedBytes {
		return &streamReceiveError{
			code:    "receive_overflow",
			message: fmt.Sprintf("stream %d receive queue is full", st.id),
		}
	}
	// The session's and the engine's budgets too, so a window per stream cannot multiply without limit.
	if !st.budgets.takeBytes(bytes, st.queuedBytes) {
		return &streamReceiveError{code: BusyCode, message: BusyMessage}
	}

	st.received += flowBytes
	if join {
		st.last.Payload = append(st.last.Payload, frame.Payload...)
		st.queuedBytes += bytes
		return nil
	}
	if frame.IsFIN() {
		st.receiveQueuedFIN = true
	}
	st.queuedFrames++
	st.queuedBytes += bytes
	select {
	case st.queue <- &frame:
		st.last = nil
		if plain {
			st.last = &frame
		}
		return nil
	default:
		// Unreachable unless an invariant changes: roll back conservatively.
		st.received -= flowBytes
		if frame.IsFIN() {
			st.receiveQueuedFIN = false
		}
		st.queuedFrames--
		st.queuedBytes -= bytes
		st.budgets.giveBytes(bytes)
		return &streamReceiveError{code: "receive_overflow", message: "stream receive queue is full"}
	}
}

// taken is frame as it goes to the handler: nothing joins it any more.
func (st *streamState) taken(frame *protocol.Frame) protocol.Frame {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.last == frame {
		st.last = nil
	}
	return *frame
}

func (st *streamState) dequeued(frame protocol.Frame) {
	st.mu.Lock()
	st.queuedFrames--
	if !st.closed {
		st.queuedBytes -= len(frame.Payload)
		st.budgets.giveBytes(len(frame.Payload))
	}
	st.mu.Unlock()
}

func (st *streamState) isClosed() bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.closed
}

func (st *streamState) stopNow() bool {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return false
	}
	st.closed = true
	left := st.queuedBytes
	st.queuedBytes = 0
	st.mu.Unlock()
	st.budgets.giveBytes(left)
	st.budgets.giveStream()
	st.stop.Do(func() { close(st.done) })
	return true
}

func (st *streamState) updateSendMax(max uint64) {
	st.mu.Lock()
	if !st.closed && max > st.sendMax {
		st.sendMax = max
		close(st.sendWake)
		st.sendWake = make(chan struct{})
	}
	st.mu.Unlock()
}

func (st *streamState) reserveSend(bytes uint64, sessionDone <-chan struct{}) error {
	if !st.flow || bytes == 0 {
		st.mu.Lock()
		closed := st.closed
		st.mu.Unlock()
		if closed {
			return errStreamClosed
		}
		return nil
	}

	for {
		st.mu.Lock()
		if st.closed {
			st.mu.Unlock()
			return errStreamClosed
		}
		if st.sent <= st.sendMax && bytes <= st.sendMax-st.sent {
			st.sent += bytes
			st.mu.Unlock()
			return nil
		}
		if st.ending {
			st.mu.Unlock()
			return errNoCredit
		}
		wake := st.sendWake
		st.mu.Unlock()

		select {
		case <-wake:
		case <-st.done:
			return errStreamClosed
		case <-sessionDone:
			return errors.New("session closed")
		}
	}
}

func (s *Session) sendWindowUpdate(st *streamState, max uint64) error {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return errStreamClosed
	}
	if max > st.advertised {
		st.advertised = max
	}
	st.mu.Unlock()

	update := protocol.WindowUpdate{
		Type:     protocol.ControlWindowUpdate,
		StreamID: st.id,
		MaxBytes: max,
	}
	payload, _ := json.Marshal(update)
	return s.sendFrame(0, protocol.FlagSYN, payload)
}

func (s *Session) consume(st *streamState, bytes uint64) error {
	if !st.flow || bytes == 0 {
		return nil
	}

	var update uint64
	st.mu.Lock()
	if !st.closed {
		st.consumed += bytes
		if st.consumed-st.lastUpdate >= protocol.StreamWindowUpdateThreshold {
			st.lastUpdate = st.consumed
			st.advertised = st.consumed + protocol.InitialStreamWindow
			update = st.advertised
		}
	}
	st.mu.Unlock()
	if update != 0 {
		return s.sendWindowUpdate(st, update)
	}
	return nil
}

func (s *Session) markReceiveClosed(st *streamState) {
	st.mu.Lock()
	st.receiveFIN = true
	complete := st.sendFIN
	st.mu.Unlock()
	if complete {
		s.finishState(st)
	}
}

func (s *Session) markSendClosed(st *streamState) {
	st.mu.Lock()
	st.sendFIN = true
	complete := st.receiveFIN || st.ending
	st.mu.Unlock()
	if complete {
		s.finishState(st)
	}
}

func (s *Session) finishState(st *streamState) {
	s.mu.Lock()
	if s.streams[st.id] == st {
		delete(s.streams, st.id)
	}
	s.mu.Unlock()
	st.stopNow()
}

func (s *Session) failStream(st *streamState, code, message string, notifyPeer bool) {
	s.mu.Lock()
	if s.streams[st.id] != st {
		s.mu.Unlock()
		return
	}
	delete(s.streams, st.id)
	s.mu.Unlock()
	if !st.stopNow() {
		return
	}

	stream := newStreamCtx(s, st)
	go func() {
		// The local sink first, so a blocked handler is released even if the reset cannot be sent promptly.
		if resetHandler, ok := st.handler.(streamtype.ResetHandler); ok {
			resetHandler.OnReset(stream, code, message)
		}
		// A writer may have reserved credit already: wait for its frame before putting the reset on
		// the ordered channel.
		st.writeMu.Lock()
		defer st.writeMu.Unlock()
		if notifyPeer {
			if st.flow {
				s.sendReset(st.id, code, message)
			} else {
				// Legacy peers have no full-stream reset; an empty FIN is the closest signal.
				_ = s.sendFrame(st.id, protocol.FlagFIN, nil)
			}
		}
	}()
}

func (s *Session) rejectStream(streamID uint32, code, message string) {
	s.mu.Lock()
	flow := s.negotiatedVersion >= 4
	s.mu.Unlock()
	go func() {
		if flow {
			s.sendReset(streamID, code, message)
			return
		}
		s.sendStreamError(streamID, message)
	}()
}

func (s *Session) sendReset(streamID uint32, code, message string) {
	reset := protocol.StreamReset{
		Type:     protocol.ControlStreamReset,
		StreamID: streamID,
		Code:     code,
		Message:  message,
	}
	payload, _ := json.Marshal(reset)
	_ = s.sendFrame(0, protocol.FlagSYN, payload)
}

func (s *Session) applyWindowUpdate(update protocol.WindowUpdate) {
	if update.StreamID == 0 {
		return
	}
	s.mu.Lock()
	flow := s.negotiatedVersion >= 4
	st := s.streams[update.StreamID]
	s.mu.Unlock()
	if !flow || st == nil || !st.flow {
		return
	}
	if update.MaxBytes == 0 {
		s.failStream(st, "invalid_control", "window update must grant a positive maximum", true)
		return
	}
	st.updateSendMax(update.MaxBytes)
}

func (s *Session) applyStreamReset(reset protocol.StreamReset) {
	if reset.StreamID == 0 {
		return
	}
	s.mu.Lock()
	flow := s.negotiatedVersion >= 4
	st := s.streams[reset.StreamID]
	s.mu.Unlock()
	if flow && st != nil && st.flow {
		s.failStream(st, reset.Code, reset.Message, false)
	}
}

func (s *Session) resetMalformedControl(payload []byte, controlErr error) {
	var target struct {
		StreamID uint32 `json:"stream_id"`
	}
	if json.Unmarshal(payload, &target) != nil || target.StreamID == 0 {
		return
	}
	s.mu.Lock()
	flow := s.negotiatedVersion >= 4
	st := s.streams[target.StreamID]
	s.mu.Unlock()
	if flow && st != nil && st.flow {
		s.failStream(st, "invalid_control", controlErr.Error(), true)
	}
}

// The template's relay (deploy/coturn/turnserver.conf) drops whatever passes max-bps, 625,000 bytes
// in one second: the ICE checks that keep the connection as readily as the data. What is sent in
// any second, RelayRate and RelayBurst together, stays under that with the packets' own headers
// (7 %) and the acks of as much coming the other way (3 %). Must match connection.js.
const (
	RelayRate  = 500_000
	RelayBurst = 64 << 10
)

func (s *Session) pace(st *streamState, bytes int) error {
	if bytes == 0 || s.Relayed == nil || !s.Relayed() {
		return nil
	}
	r := s.relayPace.ReserveN(time.Now(), bytes)
	wait := time.NewTimer(r.Delay())
	defer wait.Stop()
	select {
	case <-wait.C:
		return nil
	case <-st.done:
		r.Cancel()
		return errStreamClosed
	case <-s.done:
		r.Cancel()
		return errStreamClosed
	}
}

func (s *Session) sendStreamFrame(streamID uint32, flags uint16, payload []byte) error {
	if err := protocol.ValidateFramePayload(payload); err != nil {
		return err
	}
	s.mu.Lock()
	st := s.streams[streamID]
	closed := s.closed
	s.mu.Unlock()
	if closed || st == nil {
		return errStreamClosed
	}

	st.writeMu.Lock()
	defer st.writeMu.Unlock()
	st.mu.Lock()
	sendFinished := st.sendFIN
	st.mu.Unlock()
	if sendFinished {
		return errStreamFinished
	}
	frame := protocol.Frame{StreamID: streamID, Flags: flags, Payload: payload}
	if err := st.reserveSend(frame.FlowBytes(), s.done); err != nil {
		if errors.Is(err, errNoCredit) {
			s.failStream(st, EndedCode, EndedMessage, true)
		}
		return err
	}
	if err := s.pace(st, len(payload)); err != nil {
		return err
	}
	if err := s.sendFrame(streamID, flags, payload); err != nil {
		s.failStream(st, "send_error", err.Error(), false)
		return err
	}
	if frame.IsFIN() {
		s.markSendClosed(st)
	}
	return nil
}

// What a stream ended by End is reset with when its peer's window cannot take what is left.
const (
	EndedCode    = "unavailable"
	EndedMessage = "unavailable"
)

// end is End for stream st. A peer decides when a stream gives its slot back only while the
// stream still carries something: after that, one that grants no credit would keep a writer
// waiting for ever, and one that never sends its FIN would keep the stream half open, each
// holding a slot for as long as the connection lasts.
func (s *Session) end(st *streamState) {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return
	}
	st.ending = true
	close(st.sendWake)
	st.sendWake = make(chan struct{})
	sent := st.sendFIN
	st.mu.Unlock()
	if sent {
		s.finishState(st)
	}
}

// Once closed it dispatches nothing, so access can be revoked at once while the connection closes later.
func (s *Session) Closed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *Session) Close() {
	s.close.Do(func() {
		s.mu.Lock()
		s.closed = true
		close(s.done)
		states := make([]*streamState, 0, len(s.streams))
		for id, st := range s.streams {
			states = append(states, st)
			delete(s.streams, id)
		}
		s.mu.Unlock()

		for _, st := range states {
			if !st.stopNow() {
				continue
			}
			if resetHandler, ok := st.handler.(streamtype.ResetHandler); ok {
				go resetHandler.OnReset(newStreamCtx(s, st), "session_closed", "session closed")
			}
		}
	})
}
