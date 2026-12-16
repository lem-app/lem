// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The least time between two of a stream's page colours passed on: a page that says them
// more often has its latest passed on after it.
const coloursEvery = 250 * time.Millisecond

// CarriesColours says whether this attachment takes the page's colours (tag 14): one that may
// type, on a holder that answers colour queries from them.
func (s *TermStream) CarriesColours() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.view && s.typ != nil && s.typ.TakesColours()
}

// Colours takes tag 14 from the frame: the colours its page draws in. A view's are dropped,
// as is anything not exactly tag 14; the latest is passed on, no more often than coloursEvery.
func (s *TermStream) Colours(p []byte) {
	if s.view {
		return
	}
	c, err := wire.DecodeColours(p)
	if err != nil {
		return
	}
	pc := screen.PageColours(c)
	s.mu.Lock()
	s.colours = &pc
	if s.coloursWait != nil {
		s.mu.Unlock()
		return
	}
	s.coloursWait = time.AfterFunc(coloursEvery, s.coloursAfter)
	typ := s.typ
	s.coloursSent = &pc
	s.mu.Unlock()
	if typ != nil {
		_ = typ.Colours(pc)
	}
}

// coloursAfter passes on colours that came while the last were too recent.
func (s *TermStream) coloursAfter() {
	s.mu.Lock()
	s.coloursWait = nil
	c, typ := s.colours, s.typ
	if c == nil || s.coloursSent != nil && *s.coloursSent == *c {
		s.mu.Unlock()
		return
	}
	s.coloursSent = c
	s.coloursWait = time.AfterFunc(coloursEvery, s.coloursAfter)
	s.mu.Unlock()
	if typ != nil {
		_ = typ.Colours(*c)
	}
}
