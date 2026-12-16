// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"fmt"
	"time"
)

// ViewRows subscribes to frames of the screen (EventRows), version RowsVersion, in place of a
// snapshot and the output after it, on a holder whose Info lists it. epoch and from are the
// frame the browser holds, which the first frame may build on; 0 for none. The first frame
// comes whether or not anything changed.
func (c *Client) ViewRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*View, error) {
	conn, err := c.dial(ctx, helloMsg{Role: roleView, ID: id, Guest: guest, Rows: RowsVersion, RowsEpoch: epoch, RowsFrom: from})
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return &View{conn: conn, r: conn}, nil
}

// TypeRows is ViewRows for a subscription that may also type, size and signal.
func (c *Client) TypeRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*Typist, error) {
	conn, err := c.dial(ctx, helloMsg{Role: roleType, ID: id, Guest: guest, Rows: RowsVersion, RowsEpoch: epoch, RowsFrom: from})
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return &Typist{View: View{conn: conn, r: conn, win: newWindow()}}, nil
}

// Ack tells the holder that the browser drew frame seq, and how often it draws; whole asks for
// a whole frame, when the browser's rows are not the screen's. A connection
// writes each frame whole, so an ack never lands inside a typist's input.
func (v *View) Ack(seq uint64, draw time.Duration, whole bool) error {
	f := jsonFrame(msgRowsAck, rowsAckMsg{Seq: seq, Draw: int(draw / time.Millisecond), Whole: whole})
	if _, err := v.conn.Write(f); err != nil {
		return fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return nil
}

// Ask passes an ask of history or find (screen.Ask's form) to the holder; its answer comes
// as EventRowsAnswer.
func (v *View) Ask(body []byte) error {
	if _, err := v.conn.Write(frame(msgRowsAsk, body)); err != nil {
		return fmt.Errorf("%w: %v", ErrUnreachable, err)
	}
	return nil
}
