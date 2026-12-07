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

package resource

import (
	"errors"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// Code is an ADR-0004 §7 error code; the values are the wire op_error codes.
type Code string

const (
	ErrNotFound            Code = "not_found" // also every unauthorised case (§6.3 steps 1-5)
	ErrPermissionDenied    Code = "permission_denied"
	ErrInvalidArgument     Code = "invalid_argument"
	ErrUnsupported         Code = "unsupported"
	ErrUnavailable         Code = "unavailable"
	ErrNotResolvable       Code = "not_resolvable"
	ErrForeignListener     Code = "foreign_listener"
	ErrBusy                Code = "busy"
	ErrIdempotencyMismatch Code = "idempotency_mismatch"
	ErrInterrupted         Code = "interrupted"
	ErrStateUnavailable    Code = "state_unavailable"
	ErrTooLarge            Code = "too_large"
	ErrNameTaken           Code = "name_taken" // another terminal (or app) on the machine has the name
	ErrInternal            Code = "internal"
)

// Error is the engine's error. Message is fixed text written by the engine
// and safe to send; Detail (stderr, paths) stays in the local journal.
// Listener is set for foreign_listener on app.create only (§4.2); ActiveOp
// for busy (§3.4).
type Error struct {
	Code      Code             `json:"code"`
	Message   string           `json:"message"`
	Retryable bool             `json:"retryable"`
	Detail    string           `json:"detail,omitempty"` // persisted locally, never sent
	Listener  *wire.OpListener `json:"listener,omitempty"`
	ActiveOp  string           `json:"active_op,omitempty"`
}

func (e *Error) Error() string {
	if e.Detail != "" {
		return string(e.Code) + ": " + e.Message + " (" + e.Detail + ")"
	}
	return string(e.Code) + ": " + e.Message
}

// Wire is the error as it may leave the engine: Detail never does.
func (e *Error) Wire() *wire.OpError {
	if e == nil {
		return nil
	}
	return &wire.OpError{Code: string(e.Code), Message: e.Message, Retryable: e.Retryable, Listener: e.Listener}
}

// Errorf builds an error with a fixed message and a local-only detail.
func Errorf(code Code, message, detail string) *Error {
	return &Error{Code: code, Message: message, Retryable: code == ErrUnavailable || code == ErrBusy, Detail: detail}
}

// NotFound is the one refusal for every unknown or unauthorised resource
// (§6.3 steps 1-5). It is always the same value, so two refusals encode to
// identical bytes whatever their cause.
func NotFound() *Error { return &Error{Code: ErrNotFound, Message: "not found"} }

// AppChanged is the refusal of a guest's app stream or dial while a
// program other than the one pinned for guests serves the app's port
// (ADR-0013 §5.2): unavailable, with the contract's fixed text
// (wire.AppChangedText), which the host turns into a 502 for an HTTP
// request and a reset for a WebSocket.
func AppChanged() *Error {
	return &Error{Code: ErrUnavailable, Message: wire.AppChangedText, Retryable: true}
}

// IsAppChanged reports whether err is AppChanged.
func IsAppChanged(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == ErrUnavailable && e.Message == wire.AppChangedText
}

// CodeOf returns err's code, internal for an error of another type.
func CodeOf(err error) Code {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ErrInternal
}

// AsError converts err to *Error, wrapping a foreign error as internal.
func AsError(err error) *Error {
	if err == nil {
		return nil
	}
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return Errorf(ErrInternal, "internal error", err.Error())
}
