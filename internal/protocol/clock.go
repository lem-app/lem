// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package protocol

import "time"

// Time rules of ADR-0002 §7.3 and §10, as constants and arithmetic.
const (
	// ClockTolerance is the ± allowance on permit nbf/exp in CP time.
	ClockTolerance = 30 * time.Second
	// SkewDisplayThreshold: the CP shows the owner an engine's skew above this.
	SkewDisplayThreshold = 60 * time.Second
	// LeaseDuration is the one lease value, on the engine's monotonic clock.
	LeaseDuration = 300 * time.Second
	// LeaseExtendInterval is how often the CP sends lease.extend.
	LeaseExtendInterval = 120 * time.Second
	// HandshakeDeadline bounds connection.request to a valid answer.
	HandshakeDeadline = 30 * time.Second
	// ConnPermitLifetime is exp - iat as the CP mints a connection permit.
	ConnPermitLifetime = 60 * time.Second
	// MaxConnPermitLifetime bounds exp - iat for a connection permit on the
	// host (§8.3.6).
	MaxConnPermitLifetime = 120 * time.Second
	// OpPermitLifetime is exp - iat as the CP mints an operation permit.
	OpPermitLifetime = 60 * time.Second
	// MaxOpPermitLifetime bounds exp - iat for an operation permit (§8.2).
	MaxOpPermitLifetime = OpPermitLifetime
	// RevocationRetention is how long, in CP time from receipt, a revoked
	// permit ID must stay on the persisted list to outlive any permit that
	// could carry it. A permit minted before the revoke has iat <= t_r (the
	// CP's time at the revoke) and is accepted only while
	// t < exp + 30 s <= iat + 150 s <= t_r + 150 s. The host's estimate of
	// CP time may lag the CP by some delta (transit of hello_ack); 180 s
	// covers a delta of up to 30 s, the same as the clock tolerance.
	RevocationRetention = MaxConnPermitLifetime + 2*ClockTolerance
)

// Clock is the engine's monotonic clock. Now returns a reading whose only
// meaning is its difference from other readings; it never reflects a wall
// clock step. AfterFunc runs f once d has elapsed on the same clock and
// returns a function that cancels it (reporting whether it did).
type Clock interface {
	Now() time.Duration
	AfterFunc(d time.Duration, f func()) (stop func() bool)
}

// SystemClock returns a Clock backed by Go's monotonic clock: readings are
// time.Since of a fixed origin, which uses the monotonic reading and so
// is immune to wall clock steps (NTP, VM or WSL resume).
func SystemClock() Clock { return systemClock{origin: time.Now()} }

type systemClock struct{ origin time.Time }

func (c systemClock) Now() time.Duration { return time.Since(c.origin) }

func (c systemClock) AfterFunc(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

// CPTime is control-plane time anchored to the monotonic clock (§7.3):
// cp_now = server_time + (mono_now - mono_at_receipt).
type CPTime struct {
	server time.Time
	at     time.Duration
}

// NewCPTime anchors server_time (from hello_ack) at the monotonic reading
// taken when that message was received.
func NewCPTime(serverTime time.Time, monoAtReceipt time.Duration) CPTime {
	return CPTime{server: serverTime.Round(0), at: monoAtReceipt}
}

// Now returns CP time for the monotonic reading mono.
func (c CPTime) Now(mono time.Duration) time.Time { return c.server.Add(mono - c.at) }

// Skew is how far the engine's wall clock (engine_time from auth.response)
// is ahead of CP time when the CP received it; negative when behind.
func Skew(engineTime, cpNow time.Time) time.Duration { return engineTime.Sub(cpNow) }
