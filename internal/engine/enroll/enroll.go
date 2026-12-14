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

// Enrollment never completes on its own: a person types yes after reading who approved,
// or --expect-issuer and --expect-account match the approver.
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

const DefaultCPOrigin = "https://app.lem.gg"

var (
	ErrAlreadyEnrolled = errors.New("enroll: this machine is already enrolled")
	ErrNeedExpect      = errors.New("enroll: non-interactive enrollment needs both --expect-issuer and --expect-account")
	ErrDenied          = errors.New("enroll: enrollment denied")
	ErrDeclined        = fmt.Errorf("%w here: the approving account was not accepted on this machine", ErrDenied)
	ErrRevokedState    = errors.New("enroll: this state directory belongs to a machine its owner removed; move it aside (for example to lem.removed) and run lem enroll again")
)

type Config struct {
	CPOrigin string
	Dir      *devstate.Dir
	Hints    wire.Hints

	In          io.Reader
	Out         io.Writer
	Interactive bool

	ExpectIssuer  string
	ExpectAccount string
	ExpectTenant  string

	Flush func()

	HTTP  *http.Client
	Match MatchFunc
	Sleep func(ctx context.Context, d time.Duration) error
}

type MatchFunc func(a expect.Approver, expectIssuer, expectAccount string) bool

const maxResponse = 256 << 10

func Run(ctx context.Context, c Config) (*devstate.Enrollment, error) {
	c.CPOrigin = strings.TrimSuffix(c.CPOrigin, "/")
	if err := protocol.ValidateOrigin(c.CPOrigin); err != nil {
		return nil, fmt.Errorf("enroll: --cp must be an https origin such as https://lem.example: %w", err)
	}
	unattended, err := c.mode()
	if err != nil {
		return nil, err
	}
	// The engine refuses to start while the revoked marker exists, and the old state belongs
	// to the removed machine: move the directory aside, never clear the marker.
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

	// A fresh key per attempt: the CP refuses a key it ever recorded, and an aborted attempt may have.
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
	// No pre-filled verification link: a URL carrying the code makes approval one click
	// for whoever is sent it.
	if u := strings.ToUpper(start.VerificationURI); strings.Contains(u, start.UserCode) ||
		strings.Contains(u, wire.FormatUserCode(start.UserCode)) {
		return nil, fmt.Errorf("enroll: the control plane offered a verification link that contains the code; refusing")
	}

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
		// The origin is known locally, not asserted by the control plane.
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
		_ = c.post(ctx, "/v1/enrollments/confirm", confirm, http.StatusNoContent, "", nil)
		return nil, ErrDeclined
	}

	// Sent once: the CP consumes the enrollment atomically; a lost response means enrolling again.
	var res wire.EnrollmentConfirmResponse
	if err := c.post(ctx, "/v1/enrollments/confirm", confirm, http.StatusOK, "enrollment.confirm.response", &res); err != nil {
		return nil, err
	}
	// Pin only the owner that was displayed and signed.
	want := wire.Principal{Iss: c.CPOrigin, Sub: ex.OwnerUserID, Ten: ex.Tenant.ID}
	if res.Owner != want {
		return nil, fmt.Errorf("enroll: the confirm response names an owner that was not approved")
	}
	// A new machine is key_version 1; a replacement keeps the ID at key_version + 1, so at least 2.
	// Anything else is not what was approved.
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
	// A new machine gets an empty state.json first, so its first start reports no state loss.
	// A replacement writes none: it did lose the replaced machine's state.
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

// An approver with no email never matches.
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

func (c *Config) show(ex wire.EnrollmentExchangeResponse) {
	verified := "unverified"
	if ex.Approver.EmailVerified {
		verified = "verified"
	}
	fmt.Fprintf(c.Out, "\nApproved by an account of %s\n", display.Sanitize(ex.Approver.Issuer, 500))
	if email := display.Sanitize(ex.Approver.Email, 254); email != "" {
		fmt.Fprintf(c.Out, "  email:  %s (%s)\n", email, verified)
	} else {
		fmt.Fprintln(c.Out, "  WARNING: the approving account has no email address. Check the issuer and name below.")
	}
	fmt.Fprintf(c.Out, "  name:   %s\n", display.Sanitize(ex.Approver.Name, 128))
	fmt.Fprintf(c.Out, "  tenant: %s (%s)\n", display.Sanitize(ex.Tenant.Name, 64), display.Sanitize(ex.Tenant.ID, 255))
	if ex.ReplacesMachineID != "" {
		fmt.Fprintf(c.Out, "  This replaces machine %s.\n", display.Sanitize(ex.ReplacesMachineID, 255))
	}
}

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

type problemError struct{ code string }

func (p *problemError) Error() string { return "enroll: control plane: " + p.code }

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
