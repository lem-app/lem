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

type Code string

const (
	ErrNotFound            Code = "not_found" // also every unauthorised case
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
	ErrNameTaken           Code = "name_taken"
	ErrInternal            Code = "internal"
)

// Message is fixed text, safe to send; Detail stays in the local journal.
type Error struct {
	Code      Code             `json:"code"`
	Message   string           `json:"message"`
	Retryable bool             `json:"retryable"`
	Detail    string           `json:"detail,omitempty"`
	Listener  *wire.OpListener `json:"listener,omitempty"`
	ActiveOp  string           `json:"active_op,omitempty"`
}

func (e *Error) Error() string {
	if e.Detail != "" {
		return string(e.Code) + ": " + e.Message + " (" + e.Detail + ")"
	}
	return string(e.Code) + ": " + e.Message
}

func (e *Error) Wire() *wire.OpError {
	if e == nil {
		return nil
	}
	return &wire.OpError{Code: string(e.Code), Message: e.Message, Retryable: e.Retryable, Listener: e.Listener}
}

func Errorf(code Code, message, detail string) *Error {
	return &Error{Code: code, Message: message, Retryable: code == ErrUnavailable || code == ErrBusy, Detail: detail}
}

// Always the same value, so every refusal encodes to identical bytes whatever its cause.
func NotFound() *Error { return &Error{Code: ErrNotFound, Message: "not found"} }

func AppChanged() *Error {
	return &Error{Code: ErrUnavailable, Message: wire.AppChangedText, Retryable: true}
}

func IsAppChanged(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == ErrUnavailable && e.Message == wire.AppChangedText
}

func CodeOf(err error) Code {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ErrInternal
}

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
