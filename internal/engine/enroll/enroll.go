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

// Package enroll is the engine's half of ADR-0002 §6: an RFC 8628-style
// device-code enrollment with the device key bound at start, the approver
// shown and confirmed locally, and a confirm signed over M_confirm.
//
// Enrollment never completes on its own. Either a person at the machine
// types "yes" after reading who approved, or the engine was started with
// both --expect-issuer and --expect-account and the approver matches them.
package enroll

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/enroll/expect"
	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// DefaultCPOrigin is the control plane `lem enroll` and `lem install` enrol
// a machine to when no --cp is given: the hosted service. Self-hosters pass
// --cp; a fork whose default is its own control plane changes this one
// constant.
const DefaultCPOrigin = "https://app.lem.gg"

// Errors a caller distinguishes.
var (
	ErrAlreadyEnrolled = errors.New("enroll: this machine is already enrolled")
	ErrNeedExpect      = errors.New("enroll: non-interactive enrollment needs both --expect-issuer and --expect-account")
	ErrDenied          = errors.New("enroll: enrollment denied")
	// ErrDeclined: the approver was not accepted here (the person did not
	// type yes, or --expect-issuer/--expect-account did not match); the
	// control plane was told. It is an ErrDenied.
	ErrDeclined     = fmt.Errorf("%w here: the approving account was not accepted on this machine", ErrDenied)
	ErrRevokedState = errors.New("enroll: this state directory belongs to a machine its owner removed; move it aside (for example to lem.removed) and run lem enroll again")
)

// Config is one enrollment.
type Config struct {
	CPOrigin string
	Dir      *devstate.Dir
	Hints    wire.Hints

	In          io.Reader // the person's answer (interactive)
	Out         io.Writer // what the person reads
	Interactive bool      // In and Out are a terminal

	ExpectIssuer  string
	ExpectAccount string
	ExpectTenant  string // optional: the tenant ID must also match

	Flush func() // discards typed-ahead input before the prompt (tcflush); nil: nothing to flush

	HTTP  *http.Client                                     // nil: TLS verified by tlstrust, no redirects
	Match MatchFunc                                        // nil: expect.Matches
	Sleep func(ctx context.Context, d time.Duration) error // nil: a timer
}

// MatchFunc is the non-interactive enrollment rule (ADR-0002 §6): whether
// the approver satisfies --expect-issuer and --expect-account. The rule
// is expect.Matches, shared with the control plane; the field is a seam
// for tests.
type MatchFunc func(a expect.Approver, expectIssuer, expectAccount string) bool

// maxResponse caps every response body the engine reads.
const maxResponse = 256 << 10

// Run enrolls the machine and returns what it persisted.
func Run(ctx context.Context, c Config) (*devstate.Enrollment, error) {
	c.CPOrigin = strings.TrimSuffix(c.CPOrigin, "/")
	if err := protocol.ValidateOrigin(c.CPOrigin); err != nil {
		return nil, fmt.Errorf("enroll: --cp must be an https origin such as https://lem.example: %w", err)
	}
	unattended, err := c.mode()
	if err != nil {
		return nil, err
	}
	// A machine its owner removed keeps its revoked marker, and the engine
	// refuses to start while it exists: enrolling into that directory
	// would succeed and then never run. The old state (state.json, the
	// journal) belongs to the removed machine too, so the directory is
	// moved aside rather than the marker cleared.
	if revoked, err := c.Dir.Revoked(); err != nil {
		return nil, err
	} else if revoked {
		return nil, ErrRevokedState
	}
	if _, err := c.Dir.LoadEnrollment(); err == nil {
		return nil, ErrAlreadyEnrolled
	} else if !errors.Is(err, devstate.ErrNotExist) {
		return nil, err
	}
	if c.HTTP == nil {
		tc, err := tlstrust.ClientConfig()
		if err != nil {
			return nil, err
		}
		c.HTTP = &http.Client{
			Timeout:       30 * time.Second,
			Transport:     &http.Transport{TLSClientConfig: tc, Proxy: http.ProxyFromEnvironment},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	if c.Match == nil {
		c.Match = expect.Matches
	}
	if c.Sleep == nil {
		c.Sleep = sleep
	}

	// A fresh key for every attempt: a key the CP has ever recorded is
	// refused at start (§6), and an aborted attempt may have recorded it.
	key, err := devstate.GenerateKey()
	if err != nil {
		return nil, err
	}
	if err := c.Dir.SaveKey(key); err != nil {
		return nil, err
	}
	pub := key.Public()

	var start wire.EnrollmentStartResponse
	if err := c.post(ctx, "/v1/enrollments", wire.EnrollmentStartRequest{
		DevicePub: protocol.EncodeBase64URL(pub[:]), Hints: c.Hints,
	}, http.StatusCreated, "enrollment.start.response", &start); err != nil {
		return nil, err
	}
	challenge, err := protocol.DecodeBase64URL(start.EnrollChallenge)
	if err != nil || len(challenge) != 32 {
		return nil, fmt.Errorf("enroll: bad enroll_challenge")
	}
	// No pre-filled verification link (§6): a URI that carries the code
	// would make approving one click for whoever is sent it.
	if u := strings.ToUpper(start.VerificationURI); strings.Contains(u, start.UserCode) ||
		strings.Contains(u, wire.FormatUserCode(start.UserCode)) {
		return nil, fmt.Errorf("enroll: the control plane offered a verification link that contains the code; refusing")
	}

	// No pre-filled link (§6): the code is shown, never put in the URL.
	fmt.Fprintf(c.Out, "\nTo enroll this machine, sign in at\n\n    %s\n\nand type this code:\n\n    %s\n\n",
		start.VerificationURI, wire.FormatUserCode(start.UserCode))
	fmt.Fprintf(c.Out, "This machine's key fingerprint: %s\n", key.Fingerprint())
	fmt.Fprintf(c.Out, "Type the code only on a page you opened yourself. Waiting for approval...\n")

	ex, err := c.poll(ctx, start)
	if err != nil {
		return nil, err
	}
	if ex.EnrollmentID != start.EnrollmentID {
		return nil, fmt.Errorf("enroll: the exchange names another enrollment")
	}
	c.show(ex)

	accept := false
	if unattended {
		accept = c.unattendedAccept(ex)
	} else {
		// Anything typed during the wait must not answer the question.
		if c.Flush != nil {
			c.Flush()
		}
		// The origin is the one thing here known locally, not asserted by
		// the control plane: it is in the question itself.
		fmt.Fprintf(c.Out, "Type yes to give this account control of this machine through %s: ", c.CPOrigin)
		accept = readYes(c.In)
	}

	decision := protocol.DecisionReject
	if accept {
		decision = protocol.DecisionAccept
	}
	msg, err := protocol.EnrollConfirm{
		CPOrigin:        c.CPOrigin,
		EnrollmentID:    start.EnrollmentID,
		DevicePub:       pub,
		EnrollChallenge: [32]byte(challenge),
		Decision:        decision,
		TenantID:        ex.Tenant.ID,
		OwnerUserID:     ex.OwnerUserID,
	}.Encode()
	if err != nil {
		return nil, fmt.Errorf("enroll: %w", err)
	}
	confirm := wire.EnrollmentConfirmRequest{
		DeviceCode: start.DeviceCode,
		Decision:   decision,
		Sig:        protocol.EncodeBase64URL(key.Sign(msg)),
	}
	if !accept {
		// The CP marks the enrollment denied and tells the approver.
		_ = c.post(ctx, "/v1/enrollments/confirm", confirm, http.StatusNoContent, "", nil)
		return nil, ErrDeclined
	}

	// Sent once: the CP consumes the enrollment atomically, so there is
	// nothing to retry with. A lost response means enrolling again.
	var res wire.EnrollmentConfirmResponse
	if err := c.post(ctx, "/v1/enrollments/confirm", confirm, http.StatusOK, "enrollment.confirm.response", &res); err != nil {
		return nil, err
	}
	// Pin only the owner that was displayed and signed (App. B).
	want := wire.Principal{Iss: c.CPOrigin, Sub: ex.OwnerUserID, Ten: ex.Tenant.ID}
	if res.Owner != want {
		return nil, fmt.Errorf("enroll: the confirm response names an owner that was not approved")
	}
	// A new machine starts at key_version 1. A replacement (§11) keeps the
	// replaced machine's ID and records the new key as key_version + 1, so
	// it is at least 2. Anything else is not what was approved.
	switch {
	case ex.ReplacesMachineID == "" && res.KeyVersion != 1:
		return nil, fmt.Errorf("enroll: the confirm response gives key_version %d for a new machine, want 1", res.KeyVersion)
	case ex.ReplacesMachineID != "" && (res.KeyVersion < 2 || res.MachineID != ex.ReplacesMachineID):
		return nil, fmt.Errorf("enroll: the confirm response does not replace the machine that was approved")
	}
	e := &devstate.Enrollment{
		CPOrigin:        c.CPOrigin,
		MachineID:       res.MachineID,
		KeyVersion:      res.KeyVersion,
		Owner:           devstate.Owner{Iss: res.Owner.Iss, Sub: res.Owner.Sub, Ten: res.Owner.Ten},
		ContinuityToken: res.ContinuityToken,
	}
	for _, a := range res.PermitAnchors {
		e.PermitAnchors = append(e.PermitAnchors, devstate.Anchor{Kid: a.Kid, Pub: a.Pub})
	}
	// A new machine's engine starts from an empty state, written here,
	// before enrollment.json: its first start then finds it and reports no
	// state loss, which would end its app shares lost_on_machine rather
	// than resource_gone for that whole run (ADR-0013 §5.1). A missing
	// state.json stays state loss for the engine. A replacement writes
	// none: its first start has lost the replaced machine's state (the
	// grants it held are gone; ADR-0013 §5.1 ends them lost_on_machine),
	// and adopts the surviving terminals (ADR-0004 §8). A state.json
	// already in the directory is kept, as before.
	if ex.ReplacesMachineID == "" {
		if _, err := state.Create(c.Dir.Path()); err != nil {
			return nil, err
		}
	}
	if err := c.Dir.SaveEnrollment(e); err != nil {
		return nil, err
	}
	fmt.Fprintf(c.Out, "Enrolled as machine %s.\n", e.MachineID)
	return e, nil
}

// mode decides interactive or unattended before anything is created.
func (c *Config) mode() (unattended bool, err error) {
	switch {
	case c.ExpectIssuer != "" && c.ExpectAccount != "":
		return true, nil
	case c.ExpectIssuer != "" || c.ExpectAccount != "" || c.ExpectTenant != "":
		return false, ErrNeedExpect
	case !c.Interactive:
		return false, ErrNeedExpect
	}
	return false, nil
}

// unattendedAccept applies --expect-issuer, --expect-account and the
// optional --expect-tenant. An approver with no email never matches.
func (c *Config) unattendedAccept(ex wire.EnrollmentExchangeResponse) bool {
	a := expect.Approver{Issuer: ex.Approver.Issuer, Email: ex.Approver.Email, EmailVerified: ex.Approver.EmailVerified}
	if a.Email == "" {
		fmt.Fprintln(c.Out, "The approving account has no email address, so --expect-account cannot match. Rejecting.")
		return false
	}
	if c.Match(a, c.ExpectIssuer, c.ExpectAccount) && (c.ExpectTenant == "" || c.ExpectTenant == ex.Tenant.ID) {
		return true
	}
	fmt.Fprintf(c.Out, "The approver does not match --expect-issuer/--expect-account")
	if c.ExpectTenant != "" {
		fmt.Fprintf(c.Out, "/--expect-tenant")
	}
	fmt.Fprintln(c.Out, ". Rejecting.")
	return false
}

// show prints who approved: issuer and email before the display name, all
// of it sanitised (ADR-0002 App. B).
func (c *Config) show(ex wire.EnrollmentExchangeResponse) {
	verified := "unverified"
	if ex.Approver.EmailVerified {
		verified = "verified"
	}
	fmt.Fprintf(c.Out, "\nApproved by an account of %s\n", display.Sanitize(ex.Approver.Issuer, 500))
	if email := display.Sanitize(ex.Approver.Email, 254); email != "" {
		fmt.Fprintf(c.Out, "  email:  %s (%s)\n", email, verified)
	} else {
		// The contract is making email optional (feat/control-live): say
		// so plainly rather than show a placeholder.
		fmt.Fprintln(c.Out, "  WARNING: the approving account has no email address. Check the issuer and name below.")
	}
	fmt.Fprintf(c.Out, "  name:   %s\n", display.Sanitize(ex.Approver.Name, 128))
	fmt.Fprintf(c.Out, "  tenant: %s (%s)\n", display.Sanitize(ex.Tenant.Name, 64), display.Sanitize(ex.Tenant.ID, 255))
	if ex.ReplacesMachineID != "" {
		fmt.Fprintf(c.Out, "  This replaces machine %s.\n", display.Sanitize(ex.ReplacesMachineID, 255))
	}
}

// readYes reads one line and accepts exactly "yes" (N-07: "y", "", "no"
// and anything else deny).
func readYes(in io.Reader) bool {
	if in == nil {
		return false
	}
	line, err := bufio.NewReaderSize(io.LimitReader(in, 64), 64).ReadString('\n')
	if err != nil && !(errors.Is(err, io.EOF) && line != "") {
		return false
	}
	line = strings.TrimSuffix(line, "\n")
	line = strings.TrimSuffix(line, "\r")
	return line == "yes"
}

// poll exchanges the device code until approval, honouring slow_down
// (+5 s) and the enrollment's lifetime.
func (c *Config) poll(ctx context.Context, start wire.EnrollmentStartResponse) (wire.EnrollmentExchangeResponse, error) {
	interval := time.Duration(start.Interval) * time.Second
	deadline := time.Now().Add(time.Duration(start.ExpiresIn) * time.Second)
	for {
		if err := c.Sleep(ctx, interval); err != nil {
			return wire.EnrollmentExchangeResponse{}, err
		}
		var ex wire.EnrollmentExchangeResponse
		err := c.post(ctx, "/v1/enrollments/exchange", wire.EnrollmentExchangeRequest{DeviceCode: start.DeviceCode},
			http.StatusOK, "enrollment.exchange.response", &ex)
		var p *problemError
		switch {
		case err == nil:
			return ex, nil
		case errors.As(err, &p) && p.code == "authorization_pending":
		case errors.As(err, &p) && p.code == "slow_down":
			interval += 5 * time.Second
		case errors.As(err, &p) && p.code == "access_denied":
			return ex, ErrDenied
		default:
			return ex, err
		}
		if time.Now().After(deadline) {
			return ex, fmt.Errorf("enroll: the code expired before it was approved")
		}
	}
}

// problemError is an RFC 9457 problem from the CP.
type problemError struct{ code string }

func (p *problemError) Error() string { return "enroll: control plane: " + p.code }

// post sends body to path and decodes a response with status want into
// out (a pointer to the wire type named name), through wire.Decode only.
func (c *Config) post(ctx context.Context, path string, body any, want int, name string, out any) error {
	b, err := wire.Encode(wire.ChanHTTP, body)
	if err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.CPOrigin+path, bytes.NewReader(b))
	if err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	if len(raw) > maxResponse {
		return fmt.Errorf("enroll: response over %d bytes", maxResponse)
	}
	if resp.StatusCode != want {
		if v, err := wire.Decode(wire.ChanHTTP, "problem", raw); err == nil {
			return &problemError{code: v.(*wire.Problem).Code}
		}
		return fmt.Errorf("enroll: %s: unexpected status %d", path, resp.StatusCode)
	}
	if name == "" {
		return nil
	}
	v, err := wire.Decode(wire.ChanHTTP, name, raw)
	if err != nil {
		return fmt.Errorf("enroll: %s: %w", path, err)
	}
	switch o := out.(type) {
	case *wire.EnrollmentStartResponse:
		*o = *v.(*wire.EnrollmentStartResponse)
	case *wire.EnrollmentExchangeResponse:
		*o = *v.(*wire.EnrollmentExchangeResponse)
	case *wire.EnrollmentConfirmResponse:
		*o = *v.(*wire.EnrollmentConfirmResponse)
	default:
		return fmt.Errorf("enroll: no decoder for %T", out)
	}
	return nil
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
