// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type frameReader struct {
	mu     sync.Mutex
	v      screen.View
	other  int
	frames int
	err    error
}

func readFrames(t *testing.T, s *TermStream, ack bool) *frameReader {
	r := &frameReader{}
	go func() {
		var buf []byte
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			if p[0] != wire.TagFrames {
				r.mu.Lock()
				if p[0] == tagStdout || p[0] == wire.TagSnapshot {
					r.other++
				}
				r.mu.Unlock()
				continue
			}
			buf = append(buf, p[wire.FramesHead:]...)
			if p[1] != 1 {
				continue
			}
			r.mu.Lock()
			err = r.v.Apply(buf)
			seq := r.v.Seq
			r.frames++
			if err != nil {
				r.err = err
			}
			r.mu.Unlock()
			buf = nil
			if ack && err == nil {
				s.AckFrame(seq, 16*time.Millisecond, false)
			}
			if s.view {
				// As the host does once the connection has written it.
				s.ViewFrameWritten()
			}
		}
	}()
	return r
}

func (r *frameReader) has(text string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, l := range r.v.Lines {
		var b strings.Builder
		for _, c := range l.Cells(r.v.Cols) {
			b.WriteString(c.Text)
		}
		if strings.Contains(b.String(), text) {
			return true
		}
	}
	return false
}

func (e *env) attachFrames(id string, mode provider.AttachMode) *TermStream {
	e.t.Helper()
	act := protocol.ActTerminalAttach
	s, err := e.m.openTerminal(WithFrames(context.Background(), []int{1}, 0, 0), e.lease(trm(id), act), trm(id), mode, 80, 24)
	if err != nil {
		e.t.Fatalf("attach %s: %v", id, err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

// An attachment whose browser asks for frames is sent frames and neither a snapshot nor
// output: a typing one that acks them, and a view, whose frames the engine acks. One that
// does not ask is the snapshot stream as before.
func TestFramesAttachments(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("frames")
	ty := e.attachFrames(id, provider.AttachControl)
	if !ty.CarriesFrames() {
		t.Fatal("the typing attachment does not carry frames")
	}
	tr := readFrames(t, ty, true)
	vw := e.attachFrames(id, provider.AttachView)
	vr := readFrames(t, vw, false)
	plain := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	_, _ = ty.Write([]byte("echo frames$((6*7))\r"))
	for name, r := range map[string]*frameReader{"typist": tr, "view": vr} {
		if !eventually(10*time.Second, func() bool { return r.has("frames42") }) {
			t.Fatalf("the %s's frames never showed the output", name)
		}
		r.mu.Lock()
		if r.err != nil || r.other != 0 {
			t.Errorf("the %s: %v, %d DATs of snapshots or output", name, r.err, r.other)
		}
		r.mu.Unlock()
	}
	if !eventually(10*time.Second, func() bool { return plain.has("frames42") }) {
		t.Fatal("the attachment that asked for no frames never showed the output")
	}
	plain.mu.Lock()
	for _, p := range plain.dats {
		if p[0] == wire.TagFrames {
			t.Error("an attachment that asked for no frames was sent one")
			break
		}
	}
	plain.mu.Unlock()
}

// A view's frame is owed its ack before its last piece is handed on: the connection may write
// that piece, and say so, before the reader runs again, and a word that finds no frame owed is
// lost, after which the holder sends the view nothing more.
func TestAViewsFrameIsOwedItsAckBeforeItIsHandedOn(t *testing.T) {
	// Nobody takes the piece, so the reader stays at handing it on.
	s := &TermStream{view: true, out: make(chan []byte), done: make(chan struct{})}
	s.fr.head, s.fr.pending = true, 7
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		s.frame(ptyholder.Event{Kind: ptyholder.EventRows, Last: true, Data: []byte("the last piece")})
	}()
	defer func() { close(s.done); <-ended }()
	if !eventually(5*time.Second, func() bool {
		s.fr.vmu.Lock()
		defer s.fr.vmu.Unlock()
		return slices.Equal(s.fr.viewed, []uint64{7})
	}) {
		t.Fatal("a frame being handed on is not owed its ack")
	}
}

// History through the engine: an ask on a stream of frames goes to the holder, and its answer
// comes back on tag 6 in pieces, a view's as well.
func TestFramesHistoryThroughTheEngine(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("history")
	ty := e.attachFrames(id, provider.AttachControl)
	vw := e.attachFrames(id, provider.AttachView)
	var mu sync.Mutex
	got := map[*TermStream][]screen.Answer{}
	read := func(s *TermStream) {
		var buf []byte
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			if p[0] == wire.TagFrames && s.view && p[1] == 1 {
				s.ViewFrameWritten()
			}
			if p[0] != wire.TagHistory {
				continue
			}
			buf = append(buf, p[2:]...)
			if p[1] != 1 {
				continue
			}
			a, err := screen.DecodeAnswer(buf)
			buf = nil
			if err != nil {
				t.Errorf("an answer refused: %v", err)
				return
			}
			mu.Lock()
			got[s] = append(got[s], a)
			mu.Unlock()
		}
	}
	go read(ty)
	go read(vw)
	_, _ = ty.Write([]byte("for i in $(seq 1 500); do echo engine history $i; done\r"))
	for _, s := range []*TermStream{ty, vw} {
		if !eventually(15*time.Second, func() bool {
			s.FramesAsk(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: 9, Needle: "engine history 250"}))
			time.Sleep(200 * time.Millisecond)
			mu.Lock()
			defer mu.Unlock()
			for _, a := range got[s] {
				if a.ID == 9 && len(a.Hits) > 0 {
					return true
				}
			}
			return false
		}) {
			t.Fatalf("no hit for the view %v", s.view)
		}
	}
}

// framesOf records, for each subscription to frames the manager asks the holder for, whether
// it was for a guest's attachment.
type framesOf struct {
	*ptyholder.Provider
	asked whose
}

func (f *framesOf) ViewRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*ptyholder.View, error) {
	f.asked.note(guest)
	return f.Provider.ViewRows(ctx, id, guest, epoch, from)
}

func (f *framesOf) TypeRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*ptyholder.Typist, error) {
	f.asked.note(guest)
	return f.Provider.TypeRows(ctx, id, guest, epoch, from)
}

// The planted attack: a guest's window, one that types and one that only views, asks for
// frames. The control: each is served the byte stream, as an engine without frames serves it,
// and no frame is made for either; the owner's window that asks is still sent frames.
func TestFramesAreTheOwnersAlone(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	f := &framesOf{Provider: e.hold.Provider()}
	e.terminals = func() provider.TerminalProvider { return f }
	e.restart()
	id := e.createTerminal("guests")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	viewer := protocol.Principal{Issuer: owner.Issuer, Subject: "u_viewer", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, viewer.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	g := e.guestAttachFrames(id, shrB, typist, provider.AttachControl)
	v := e.guestAttachFrames(id, shrA, viewer, provider.AttachView)
	for name, s := range map[string]*TermStream{"typing guest": g, "viewing guest": v} {
		if s.CarriesFrames() {
			t.Errorf("the %s's attachment carries frames", name)
		}
	}
	gc, vc := collect(g), collect(v)
	_, _ = g.Write([]byte("echo bytes$((6*7))\r"))
	for name, c := range map[string]*collector{"typing guest": gc, "viewing guest": vc} {
		if !eventually(10*time.Second, func() bool { return c.snapshots() >= 1 && c.has("bytes42") }) {
			t.Fatalf("the %s was not served the byte stream: %q", name, c.text())
		}
		if n := len(c.tagged(wire.TagFrames)); n != 0 {
			t.Errorf("the %s was sent %d DATs of frames", name, n)
		}
	}
	if said := f.asked.said(); len(said) != 0 {
		t.Fatalf("frames were asked of the holder for a guest's attachment: %v", said)
	}
	own := e.attachFrames(id, provider.AttachControl)
	if !own.CarriesFrames() {
		t.Fatal("the owner's attachment does not carry frames")
	}
	r := readFrames(t, own, true)
	if !eventually(10*time.Second, func() bool { return r.has("bytes42") }) {
		t.Fatal("the owner's frames never showed the output")
	}
	if said := f.asked.said(); len(said) == 0 || slices.Contains(said, true) {
		t.Errorf("the owner's frames were asked of the holder as: %v", said)
	}
}
