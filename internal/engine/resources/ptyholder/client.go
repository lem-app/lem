// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"time"
)

// Client is the engine's end. Each call is its own connection, so a holder that was restarted
// is simply found again; a subscription holds one for as long as it lasts.
type Client struct {
	Socket string
}

// ErrUnreachable wraps every failure to reach a holder, as against a refusal by one.
var ErrUnreachable = errors.New("holder: unreachable")

// ErrOtherVersion is a state of its own, neither "no holder" nor a refusal of one request: a
// holder from another version of Lem has the socket, and with it the user's running
// terminals. It speaks another protocol, so this engine can use none of them and can start no
// holder of its own beside it. Nothing ends that holder but the user's word: its terminals
// must end before this version's holder can start.
var ErrOtherVersion = errors.New("holder: a holder of another version is running; its terminals must end before this version's can start")

// VersionError is ErrOtherVersion with the version the running holder speaks; 0 when it did
// not say.
type VersionError struct {
	Holder  int
	refusal *Error
}

func (e *VersionError) Error() string {
	return fmt.Sprintf("%v (it speaks protocol version %d, this engine %d)", ErrOtherVersion, e.Holder, Version)
}
func (e *VersionError) Is(target error) bool { return target == ErrOtherVersion }
func (e *VersionError) Unwrap() error        { return e.refusal }

// refusal is the error for a refusal the holder sent.
func refusal(e *Error) error {
	if e.Code == CodeVersion {
		return &VersionError{Holder: e.V, refusal: e}
	}
	return e
}

func (c *Client) dial(ctx context.Context, h helloMsg) (*net.UnixConn, error) {
	uid := os.Geteuid()
	// A socket in a directory someone else can write may be someone else's holder.
	if err := checkDir(c.Socket, uid); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	var d net.Dialer
	nc, err := d.DialContext(ctx, "unix", c.Socket)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	conn := nc.(*net.UnixConn)
	if peer, err := peerUID(conn); err != nil || peer != uid {
		_ = conn.Close()
		return nil, fmt.Errorf("%w: the listener is not this user's (uid %d, error %v)", ErrUnreachable, peer, err)
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	} else {
		_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	}
	h.V = Version
	if _, err := conn.Write(jsonFrame(msgHello, h)); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return conn, nil
}

// reply reads one answer: msgOK into out, or the holder's refusal.
func reply(conn net.Conn, out any) error {
	typ, body, err := readFrame(conn)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	switch typ {
	case msgOK:
		if out == nil {
			return nil
		}
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("%w: an answer that is not understood", ErrUnreachable)
		}
		return nil
	case msgErr:
		var e Error
		if json.Unmarshal(body, &e) != nil || e.Code == "" {
			return fmt.Errorf("%w: a refusal that is not understood", ErrUnreachable)
		}
		return refusal(&e)
	}
	return fmt.Errorf("%w: an answer of type %d", ErrUnreachable, typ)
}

func (c *Client) call(ctx context.Context, typ byte, in, out any) (Info, error) {
	conn, err := c.dial(ctx, helloMsg{Role: roleControl})
	if err != nil {
		return Info{}, err
	}
	defer conn.Close()
	var info Info
	if err := reply(conn, &info); err != nil {
		return Info{}, err
	}
	if typ == msgHello {
		return info, nil
	}
	if _, err := conn.Write(jsonFrame(typ, in)); err != nil {
		return info, fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return info, reply(conn, out)
}

func (c *Client) Hello(ctx context.Context) (Info, error) {
	return c.call(ctx, msgHello, nil, nil)
}

// Create is idempotent on id: a terminal that exists is returned as it is.
func (c *Client) Create(ctx context.Context, id, cwd string, cols, rows uint16) (Info, TermInfo, error) {
	var t TermInfo
	info, err := c.call(ctx, msgCreate, createMsg{ID: id, Cwd: cwd, Cols: cols, Rows: rows}, &t)
	return info, t, err
}

func (c *Client) List(ctx context.Context) (Info, []TermInfo, error) {
	var l listMsg
	if _, err := c.call(ctx, msgList, struct{}{}, &l); err != nil {
		return Info{}, nil, err
	}
	return l.Info, l.Terminals, nil
}

// Close ends the terminal and makes the holder forget it; one that is not there is no error.
func (c *Client) Close(ctx context.Context, id string) error {
	_, err := c.call(ctx, msgClose, idMsg{ID: id}, nil)
	return err
}

func (c *Client) Status(ctx context.Context, id string) (Info, TermInfo, error) {
	var t TermInfo
	info, err := c.call(ctx, msgStatus, idMsg{ID: id}, &t)
	return info, t, err
}

func (c *Client) Stats(ctx context.Context) (Stats, error) {
	var s Stats
	_, err := c.call(ctx, msgStats, struct{}{}, &s)
	return s, err
}

type EventKind int

const (
	// The terminal as it stands; whatever was shown before is replaced. The first event of a
	// subscription, and again whenever the subscriber fell behind.
	EventSnapshot EventKind = iota + 1
	// The shell's output after the last snapshot's offset, in order, with nothing left out.
	EventOutput
	EventSize
	// The shell ended; the last event.
	EventExit
)

type Event struct {
	Kind EventKind
	// EventSnapshot: VT text, the offset in the shell's output it stands at, and what the
	// program last set as title and status. EventOutput: the bytes.
	Data          []byte
	Offset        uint64
	Title, Status string
	// EventSnapshot and EventSize.
	Cols, Rows uint16
	// EventExit.
	ExitCode *int
	Signal   string
}

// View is a subscription that watches. It has no way to type, resize or signal: not a refused
// one, none.
type View struct {
	conn net.Conn
	// A snapshot being put together.
	snap *Event
	want int
}

// Typist is a subscription that may also type, size the terminal and signal its foreground job.
type Typist struct {
	View
	wmu sync.Mutex
}

func (c *Client) attach(ctx context.Context, id, role string) (net.Conn, error) {
	conn, err := c.dial(ctx, helloMsg{Role: role, ID: id})
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

// View subscribes without a way to write. The first Next is the snapshot, or the holder's
// refusal.
func (c *Client) View(ctx context.Context, id string) (*View, error) {
	conn, err := c.attach(ctx, id, roleView)
	if err != nil {
		return nil, err
	}
	return &View{conn: conn}, nil
}

func (c *Client) Type(ctx context.Context, id string) (*Typist, error) {
	conn, err := c.attach(ctx, id, roleType)
	if err != nil {
		return nil, err
	}
	return &Typist{View: View{conn: conn}}, nil
}

// Next waits for the next event. After an error, or an EventExit, there are no more.
func (v *View) Next() (Event, error) {
	for {
		typ, body, err := readFrame(v.conn)
		if err != nil {
			return Event{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
		}
		switch typ {
		case msgSnap:
			var m snapMsg
			if json.Unmarshal(body, &m) != nil || m.Bytes < 0 {
				return Event{}, fmt.Errorf("%w: a snapshot that is not understood", ErrUnreachable)
			}
			ev := Event{Kind: EventSnapshot, Offset: m.Offset, Title: m.Title, Status: m.Status, Cols: m.Cols, Rows: m.Rows}
			if m.Bytes == 0 {
				v.snap = nil
				return ev, nil
			}
			v.snap, v.want = &ev, m.Bytes
		case msgSnapData:
			if v.snap == nil || len(body) > v.want {
				return Event{}, fmt.Errorf("%w: snapshot data out of place", ErrUnreachable)
			}
			v.snap.Data = append(v.snap.Data, body...)
			if v.want -= len(body); v.want == 0 {
				ev := *v.snap
				v.snap = nil
				return ev, nil
			}
		case msgOutput:
			if v.snap != nil {
				return Event{}, fmt.Errorf("%w: output inside a snapshot", ErrUnreachable)
			}
			return Event{Kind: EventOutput, Data: body}, nil
		case msgSize:
			var m sizeMsg
			if json.Unmarshal(body, &m) != nil {
				return Event{}, fmt.Errorf("%w: a size that is not understood", ErrUnreachable)
			}
			return Event{Kind: EventSize, Cols: m.Cols, Rows: m.Rows}, nil
		case msgExit:
			var m exitMsg
			if json.Unmarshal(body, &m) != nil {
				return Event{}, fmt.Errorf("%w: an exit that is not understood", ErrUnreachable)
			}
			return Event{Kind: EventExit, ExitCode: m.ExitCode, Signal: m.Signal}, nil
		case msgErr:
			var e Error
			if json.Unmarshal(body, &e) != nil || e.Code == "" {
				return Event{}, fmt.Errorf("%w: a refusal that is not understood", ErrUnreachable)
			}
			return Event{}, refusal(&e)
		default:
			return Event{}, fmt.Errorf("%w: a message of type %d", ErrUnreachable, typ)
		}
	}
}

func (v *View) Close() error { return v.conn.Close() }

func (t *Typist) send(f []byte) error {
	t.wmu.Lock()
	defer t.wmu.Unlock()
	if _, err := t.conn.Write(f); err != nil {
		return fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return nil
}

// Input hands p to the shell as if typed.
func (t *Typist) Input(p []byte) error {
	for len(p) > 0 {
		n := min(len(p), MaxFrame)
		if err := t.send(frame(msgInput, p[:n])); err != nil {
			return err
		}
		p = p[n:]
	}
	return nil
}

// Resize sizes the terminal for everyone; the holder keeps each side within 2 to 1000.
func (t *Typist) Resize(cols, rows uint16) error {
	return t.send(jsonFrame(msgResize, sizeMsg{Cols: cols, Rows: rows}))
}

// Signal sends HUP, INT, QUIT, TERM or KILL to the terminal's foreground job.
func (t *Typist) Signal(name string) error {
	return t.send(jsonFrame(msgSignal, signalMsg{Name: name}))
}

// SetReadDeadline bounds the wait of Next; a snapshot can be a while coming when the program
// is in the middle of a very long sequence.
func (v *View) SetReadDeadline(t time.Time) error { return v.conn.SetReadDeadline(t) }
