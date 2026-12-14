// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import "time"

const (
	ClockTolerance        = 30 * time.Second
	SkewDisplayThreshold  = 60 * time.Second
	LeaseDuration         = 300 * time.Second
	LeaseExtendInterval   = 120 * time.Second
	HandshakeDeadline     = 30 * time.Second
	ConnPermitLifetime    = 60 * time.Second
	MaxConnPermitLifetime = 120 * time.Second
	OpPermitLifetime      = 60 * time.Second
	MaxOpPermitLifetime   = OpPermitLifetime
	// Outlives any permit minted before the revoke: t < exp + 30 s <= iat + 150 s
	// <= t_r + 150 s, plus 30 s for the host's lag behind CP time.
	RevocationRetention = MaxConnPermitLifetime + 2*ClockTolerance
)

type Clock interface {
	Now() time.Duration
	AfterFunc(d time.Duration, f func()) (stop func() bool)
}

// Monotonic: immune to wall clock steps (NTP, VM or WSL resume).
func SystemClock() Clock { return systemClock{origin: time.Now()} }

type systemClock struct{ origin time.Time }

func (c systemClock) Now() time.Duration { return time.Since(c.origin) }

func (c systemClock) AfterFunc(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

type CPTime struct {
	server time.Time
	at     time.Duration
}

func NewCPTime(serverTime time.Time, monoAtReceipt time.Duration) CPTime {
	return CPTime{server: serverTime.Round(0), at: monoAtReceipt}
}

func (c CPTime) Now(mono time.Duration) time.Time { return c.server.Add(mono - c.at) }

func Skew(engineTime, cpNow time.Time) time.Duration { return engineTime.Sub(cpNow) }
