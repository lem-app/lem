// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux

package host

import (
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
)

func listAddresses() ([]*transport.Interface, error) {
	n, err := stdnet.NewNet()
	if err != nil {
		return nil, err
	}
	return n.Interfaces()
}
