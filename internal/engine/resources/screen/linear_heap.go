// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux && !darwin

package screen

import "errors"

// An instance's memory is the collector's: a slice that is copied to a
// larger one as it grows, and given back when a collection finds it.
const mapped = false

var errUnmapped = errors.New("screen: no mapping on this system")

func reserve(uint64) ([]byte, error)      { return nil, errUnmapped }
func commit([]byte, uint64, uint64) error { return errUnmapped }
func unreserve([]byte) error              { return nil }
