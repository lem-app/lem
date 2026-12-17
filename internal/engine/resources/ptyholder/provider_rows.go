// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// Frames says whether the holder sends frames of the screen (Info.Rows).
func (p *Provider) Frames(ctx context.Context) bool {
	info, err := p.Client.Hello(ctx)
	return err == nil && info.Rows&(1<<RowsVersion) != 0
}

// ViewRows is View for an attachment of frames.
func (p *Provider) ViewRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*View, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	v, err := p.Client.ViewRows(ctx, id, guest, epoch, from)
	if err != nil {
		return nil, mapErr(err, "terminal could not be attached")
	}
	return v, nil
}

// TypeRows is Type for an attachment of frames.
func (p *Provider) TypeRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*Typist, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	t, err := p.Client.TypeRows(ctx, id, guest, epoch, from)
	if err != nil {
		return nil, mapErr(err, "terminal could not be attached")
	}
	if info, err := p.Client.Hello(ctx); err == nil {
		t.colours = info.Colours
	}
	return t, nil
}
