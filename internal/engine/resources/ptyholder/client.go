// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// Client is the engine's end. Each call is its own connection, so a holder that was restarted
// is simply found again; a subscription holds one for as long as it lasts.
type Client struct {
	Socket string
	// What the holder said of itself at the last call that reached it.
	last atomic.Pointer[Info]
}

// takesColours says whether the holder takes a typist's page colours, by what it said at the last
// call that reached it, and asks it only when none has.
func (c *Client) takesColours(ctx context.Context) bool {
	if i := c.last.Load(); i != nil {
		return i.Colours
	}
	info, err := c.Hello(ctx)
	return err == nil && info.Colours
}

// How long a holder may take to answer a hello.
const helloWait = 5 * time.Second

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
	if err := checkSocket(c.Socket, uid); err != nil {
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

// What is at the path must be a socket the user made for the user alone, as a holder leaves
// it. The directory's check keeps other users from putting anything there; this one refuses
// what got there all the same, by a mistake of the user's own or by root's hand, before a
// connection is made: a symlink that leads out of the directory, another user's socket, or
// one whose mode lets others connect should the directory ever be opened.
func checkSocket(sock string, uid int) error {
	fi, err := os.Lstat(sock)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	switch {
	case fi.Mode()&os.ModeSocket == 0:
		return fmt.Errorf("holder socket %s is not a socket (%v)", sock, fi.Mode().Type())
	case !ok || int(st.Uid) != uid:
		return fmt.Errorf("holder socket %s is not owned by uid %d", sock, uid)
	case fi.Mode().Perm()&0o077 != 0:
		return fmt.Errorf("holder socket %s is open to others (%v)", sock, fi.Mode().Perm())
	}
	return nil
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
	// A holder answers a hello at once or not at all: one that is stopped or stuck is found
	// out here, in seconds, whatever time the request itself was given.
	whole := time.Now().Add(30 * time.Second)
	if dl, ok := ctx.Deadline(); ok {
		whole = dl
	}
	if first := time.Now().Add(helloWait); first.Before(whole) {
		_ = conn.SetDeadline(first)
	}
	var info Info
	if err := reply(conn, &info); err != nil {
		return Info{}, err
	}
	c.last.Store(&info)
	if typ == msgHello {
		return info, nil
	}
	_ = conn.SetDeadline(whole)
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

// Folder is where the terminal's program in front works, and the user's home.
func (c *Client) Folder(ctx context.Context, id string) (folder, home string, err error) {
	folder, home, _, err = c.FolderInFront(ctx, id)
	return folder, home, err
}

// FolderInFront is Folder and the process ID of the program in front whose folder it is: 0
// when it is the shell's, or the holder does not say.
func (c *Client) FolderInFront(ctx context.Context, id string) (folder, home string, front int, err error) {
	var f folderMsg
	if _, err := c.call(ctx, msgFolder, idMsg{ID: id}, &f); err != nil {
		return "", "", 0, err
	}
	return f.Folder, f.Home, f.Front, nil
}

// takesFolders says whether the holder answers msgFolder, as takesColours does.
func (c *Client) takesFolders(ctx context.Context) bool {
	if i := c.last.Load(); i != nil {
		return i.Folders
	}
	info, err := c.Hello(ctx)
	return err == nil && info.Folders
}

// Whose is the terminal process pid runs in; CodeNotFound when it is none of this holder's, and
// CodeUnsupported from a holder that cannot say. It is said of the process that has the number
// now: the caller sees to it that this is still the process it means.
func (c *Client) Whose(ctx context.Context, pid int) (string, error) {
	info, err := c.Hello(ctx)
	if err != nil {
		return "", err
	}
	if !info.Whose {
		return "", errf(CodeUnsupported, "this holder cannot say whose a process is")
	}
	var m idMsg
	_, err = c.call(ctx, msgWhose, pidMsg{PID: pid}, &m)
	return m.ID, err
}

// oldForFolders says whether the holder answers and does not answer msgFolder: one that an
// update left running from an older release. A holder that does not answer is not old.
func (c *Client) oldForFolders(ctx context.Context) bool {
	i := c.last.Load()
	if i == nil {
		info, err := c.Hello(ctx)
		if err != nil {
			return false
		}
		i = &info
	}
	return !i.Folders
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
	// A typist's subscription only: a text the program asked to put on the clipboard. It is
	// no part of the output and of no snapshot, and is passed on once.
	EventCopy
	// On a view that hands snapshots on in pieces (Pieces): the next piece of the snapshot's
	// text, Size of it in all, in order and with nothing else between them.
	EventSnapshotPiece
	// On a subscription of frames (ViewRows, TypeRows), in place of snapshots and output: a
	// piece of a frame of the row stream, Last on its last.
	EventRows
	// On a subscription of frames: a piece of an answer of history or find (View.Ask), Last
	// on its last.
	EventRowsAnswer
	// On a subscription of frames: the program rang the bell.
	EventBell
)

type Event struct {
	Kind EventKind
	// EventSnapshot: VT text, the offset in the shell's output it stands at, and what the
	// program last set as title and status. EventOutput: the bytes. EventCopy: the text.
	Data          []byte
	Offset        uint64
	Title, Status string
	// EventSnapshot: the program is in the middle of a string too long to be sent from its
	// start. This is the terminal as it stood before it, which is all there is to see;
	// nothing follows until the string has ended, and then a snapshot does.
	Held bool
	// EventSnapshot and EventSize.
	Cols, Rows uint16
	// EventSnapshot: how many bytes its text has; on a view that hands it on in pieces, Data
	// is empty and the text follows as that many bytes of EventSnapshotPiece.
	Size int
	// EventRows: the frame's last piece.
	Last bool
	// EventExit.
	ExitCode *int
	Signal   string
}

// View is a subscription that watches. It has no way to type, resize or signal: not a refused
// one, none.
type View struct {
	conn net.Conn
	r    io.Reader
	// A snapshot being put together, or on a view that hands it on in pieces, one being
	// passed on.
	snap   *Event
	want   int
	pieces bool
	// A guest's on a holder that does not keep guests apart: the largest snapshot it takes,
	// gathered whole.
	whole int
	// A typist's.
	win *window
}

// maxSnapshot is the longest snapshot taken from a holder: several times what a screen at the
// bound on its memory can describe itself in. A longer one is a holder gone wrong.
const maxSnapshot = 256 << 20

// Typist is a subscription that may also type, size the terminal and signal its foreground job.
type Typist struct {
	View
	wmu sync.Mutex
	// One Input at a time: its pieces are not mixed with another's.
	imu sync.Mutex
	// The holder takes the page's colours (Info.Colours).
	colours bool
}

// window counts a typist's input that the holder has not yet said the terminal took.
type window struct {
	mu   sync.Mutex
	cond *sync.Cond
	out  int
	err  error
}

func newWindow() *window {
	w := &window{}
	w.cond = sync.NewCond(&w.mu)
	return w
}

// take waits until n more bytes may be sent.
func (w *window) take(n int) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	for w.err == nil && w.out+n > InputWindow {
		w.cond.Wait()
	}
	if w.err != nil {
		return w.err
	}
	w.out += n
	return nil
}

func (w *window) taken(n int) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if n < 0 || n > w.out {
		return false
	}
	w.out -= n
	w.cond.Broadcast()
	return true
}

func (w *window) end(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.err == nil {
		w.err = err
	}
	w.cond.Broadcast()
}

func (c *Client) attach(ctx context.Context, id, role string, guest bool) (net.Conn, error) {
	conn, err := c.dial(ctx, helloMsg{Role: role, ID: id, Guest: guest})
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

// View subscribes without a way to write. The first Next is the snapshot, or the holder's
// refusal.
func (c *Client) View(ctx context.Context, id string) (*View, error) {
	return c.ViewAs(ctx, id, false)
}

// ViewAs is View for the owner's attachment or, with guest, for a guest's: the holder counts
// the snapshots a guest's subscription holds apart from the owner's.
func (c *Client) ViewAs(ctx context.Context, id string, guest bool) (*View, error) {
	conn, err := c.attach(ctx, id, roleView, guest)
	if err != nil {
		return nil, err
	}
	return &View{conn: conn, r: conn}, nil
}

func (c *Client) Type(ctx context.Context, id string) (*Typist, error) {
	return c.TypeAs(ctx, id, false)
}

// TypeAs is Type for the owner's attachment or, with guest, for a guest's.
func (c *Client) TypeAs(ctx context.Context, id string, guest bool) (*Typist, error) {
	conn, err := c.attach(ctx, id, roleType, guest)
	if err != nil {
		return nil, err
	}
	return &Typist{View: View{conn: conn, r: conn, win: newWindow()}}, nil
}

// GuestWhole is the largest snapshot a guest's subscription takes from a holder that does
// not keep guests' snapshots apart from the owner's. There a snapshot a guest takes slowly
// would be the owner's to wait for, so a guest's is read whole, at the reader's pace, and one
// larger than this ends the subscription (ErrGuestWhole).
const GuestWhole = 4 << 20

// ErrGuestWhole is a guest's subscription, on a holder that does not keep guests apart, that
// was ended for a snapshot larger than GuestWhole. The terminal is there all the same.
var ErrGuestWhole = errors.New("a guest's snapshot too large to be read whole")

// Pieces has every snapshot from here on handed on as it comes, piece by piece, and not
// gathered whole first: whoever passes it on holds no more of it than a piece at a time. Not
// on a guest's subscription to a holder that does not keep guests apart: those are gathered.
func (v *View) Pieces() { v.pieces = v.whole == 0 }

// Streams says whether snapshots are handed on in pieces (Pieces).
func (v *View) Streams() bool { return v.pieces }

// Next waits for the next event. After an error, or an EventExit, there are no more.
func (v *View) Next() (Event, error) {
	ev, err := v.next()
	if v.win != nil {
		if err != nil {
			v.win.end(err)
		} else if ev.Kind == EventExit {
			v.win.end(fmt.Errorf("%w: the shell has exited", ErrUnreachable))
		}
	}
	return ev, err
}

func (v *View) next() (Event, error) {
	for {
		typ, body, err := readFrame(v.r)
		if err != nil {
			return Event{}, fmt.Errorf("%w: %v", ErrUnreachable, err)
		}
		// Pieces already handed on cannot be taken back: nothing but the rest of the snapshot,
		// and a typist's account of its input, may come before its end.
		if v.pieces && v.snap != nil && typ != msgSnapData && typ != msgTaken {
			return Event{}, fmt.Errorf("%w: a message of type %d inside a snapshot", ErrUnreachable, typ)
		}
		switch typ {
		case msgSnap:
			var m snapMsg
			if json.Unmarshal(body, &m) != nil || m.Bytes < 0 || m.Bytes > maxSnapshot {
				return Event{}, fmt.Errorf("%w: a snapshot that is not understood", ErrUnreachable)
			}
			if v.whole > 0 && m.Bytes > v.whole {
				return Event{}, fmt.Errorf("%w: %w of %d bytes", ErrUnreachable, ErrGuestWhole, m.Bytes)
			}
			ev := Event{Kind: EventSnapshot, Offset: m.Offset, Title: m.Title, Status: m.Status, Cols: m.Cols, Rows: m.Rows, Held: m.Held, Size: m.Bytes}
			if m.Bytes == 0 {
				v.snap = nil
				return ev, nil
			}
			v.snap, v.want = &ev, m.Bytes
			if v.pieces {
				return ev, nil
			}
		case msgSnapData:
			if v.snap == nil || len(body) > v.want {
				return Event{}, fmt.Errorf("%w: snapshot data out of place", ErrUnreachable)
			}
			if v.pieces {
				if v.want -= len(body); v.want == 0 {
					v.snap = nil
				}
				return Event{Kind: EventSnapshotPiece, Data: body}, nil
			}
			v.snap.Data = append(v.snap.Data, body...)
			if v.want -= len(body); v.want == 0 {
				ev := *v.snap
				v.snap = nil
				return ev, nil
			}
		case msgTaken:
			var m takenMsg
			if v.win == nil || json.Unmarshal(body, &m) != nil || !v.win.taken(m.Bytes) {
				return Event{}, fmt.Errorf("%w: an account of input that was not sent", ErrUnreachable)
			}
		case msgRows:
			if len(body) < 1 || body[0] > 1 || v.snap != nil {
				return Event{}, fmt.Errorf("%w: a frame that is not understood", ErrUnreachable)
			}
			return Event{Kind: EventRows, Data: body[1:], Last: body[0] == 1}, nil
		case msgBell:
			if len(body) != 0 || v.snap != nil {
				return Event{}, fmt.Errorf("%w: a bell that is not understood", ErrUnreachable)
			}
			return Event{Kind: EventBell}, nil
		case msgRowsAnswer:
			if len(body) < 1 || body[0] > 1 || v.snap != nil {
				return Event{}, fmt.Errorf("%w: an answer that is not understood", ErrUnreachable)
			}
			return Event{Kind: EventRowsAnswer, Data: body[1:], Last: body[0] == 1}, nil
		case msgOutput:
			if v.snap != nil {
				return Event{}, fmt.Errorf("%w: output inside a snapshot", ErrUnreachable)
			}
			return Event{Kind: EventOutput, Data: body}, nil
		case msgCopy:
			// Only a typist is ever told of a copy: on a view it is a holder gone wrong.
			if v.win == nil || v.snap != nil {
				return Event{}, fmt.Errorf("%w: a copy out of place", ErrUnreachable)
			}
			return Event{Kind: EventCopy, Data: body}, nil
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

func (v *View) Close() error {
	if v.win != nil {
		v.win.end(fmt.Errorf("%w: the subscription was closed", ErrUnreachable))
	}
	return v.conn.Close()
}

func (t *Typist) send(f []byte) error {
	t.wmu.Lock()
	defer t.wmu.Unlock()
	if _, err := t.conn.Write(f); err != nil {
		return fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return nil
}

// A piece of input: several fit in the window, so that one long paste keeps moving while the
// terminal takes it.
const inputPiece = InputWindow / 4

// Input hands p to the shell as if typed, all of it and in order. It waits while the program
// has not read what was sent before: no more than InputWindow is ever ahead of what the
// terminal has taken. The holder's word on that comes in through Next, so Next must be
// running for a long input to go through; Close, or the shell's exit, ends the wait. A
// Signal or a Resize does not wait behind it.
func (t *Typist) Input(p []byte) error {
	t.imu.Lock()
	defer t.imu.Unlock()
	for len(p) > 0 {
		n := min(len(p), inputPiece)
		if err := t.win.take(n); err != nil {
			return err
		}
		if err := t.send(frame(msgInput, p[:n])); err != nil {
			return err
		}
		p = p[n:]
	}
	return nil
}

// TakesColours says whether the holder takes this typist's page colours.
func (t *Typist) TakesColours() bool { return t.colours }

// Colours gives the holder the colours the typist's page draws in, which the terminal answers
// a program's colour queries from while this typist is the window in use. Nothing is sent to a
// holder that does not take them.
func (t *Typist) Colours(c screen.PageColours) error {
	if !t.colours {
		return nil
	}
	b := make([]byte, 0, ColoursLen)
	for _, x := range c {
		b = append(b, x[:]...)
	}
	return t.send(frame(msgColours, b))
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
// is in the middle of a very long string.
func (v *View) SetReadDeadline(t time.Time) error { return v.conn.SetReadDeadline(t) }

// Pending is how much of this typist's input the holder has not yet said the terminal took.
func (t *Typist) Pending() int {
	t.win.mu.Lock()
	defer t.win.mu.Unlock()
	return t.win.out
}
