// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux && !darwin

package selfupdate

import (
	"context"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func (s *Starter) start(context.Context, string) error {
	return resource.Errorf(resource.ErrUnsupported, "This machine updates Lem Engine only by hand.", "")
}
