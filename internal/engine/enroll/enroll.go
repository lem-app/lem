// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Enrolling a machine is the link ceremony with a browser of the account, and it ends with the
// machine enrolled under the account that browser named. Its secret comes either in the install line's token,
// which a browser made, or is made here and shown as a link for a browser to open. The person
// carried it from one end to the other, so nothing is asked here: whoever held the line or
// opened the link adds the machine, and the terminal names them and the way to undo it.
package enroll

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/qr"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const DefaultCPOrigin = "https://app.lem.gg"

// The words above a shown link.
const ShownWarning = "Open this yourself: whoever opens it gets this machine."

// How to take the machine back from whoever added it.
const Undo = "lem uninstall --purge-state"

var (
	ErrAlreadyEnrolled = errors.New("enroll: this machine is already enrolled")
	ErrRevokedState    = errors.New("enroll: this machine was removed by its owner")
	// A shown link needs a person at a terminal to see it.
	ErrNeedTTY  = errors.New("enroll: adding this machine shows a link, and there is no terminal to show it on")
	ErrToken    = errors.New("enroll: that is not a token from Lem: copy the whole line the browser shows")
	ErrExpired  = errors.New("enroll: the line expired: make a new one in Lem and run that")
	ErrUsed     = errors.New("enroll: this line was already used: make a new one in Lem and run that")
	ErrTimeout  = errors.New("enroll: no browser answered in time")
	ErrTampered = errors.New("enroll: the browser's answer did not check out against this line; nothing was enrolled")
	// The control plane confirmed another machine or owner than the browser named.
	ErrMismatch = errors.New("enroll: the control plane's confirmation does not match what the browser named; nothing was enrolled")
)

type Config struct {
	CPOrigin string
	Dir      *devstate.Dir
	Platform wire.Platform
	Hostname string
	// A line's token; empty for a link shown here.
	Token string

	Out io.Writer
	// The controlling terminal, the only place a shown link is written; nil when there is none.
	TTY io.Writer

	HTTP  *http.Client
	Sleep func(ctx context.Context, d time.Duration) error
	Now   func() time.Time
	Rand  io.Reader
}

// Who added the machine, as the reply and the control plane say.
type Result struct {
	Enrollment *devstate.Enrollment
	Browser    string
	Account    string
	// The browser that added it named the account's lock.
	Locked bool
}

const maxResponse = 256 << 10

func Run(ctx context.Context, c Config) (*Result, error) {
	c.CPOrigin = strings.TrimSuffix(c.CPOrigin, "/")
	if err := protocol.ValidateOrigin(c.CPOrigin); err != nil {
		return nil, fmt.Errorf("enroll: --cp must be an https origin such as https://lem.example: %w", err)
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
	if err := c.defaults(); err != nil {
		return nil, err
	}
	var (
		link   protocol.LinkSecret
		shown  string
		secret [16]byte
		err    error
	)
	if c.Token != "" {
		if link, err = protocol.ParseLinkToken(strings.TrimSpace(c.Token)); err != nil {
			return nil, ErrToken
		}
	} else {
		if c.TTY == nil {
			return nil, ErrNeedTTY
		}
		var rid [16]byte
		if _, err := io.ReadFull(c.Rand, rid[:]); err != nil {
			return nil, err
		}
		if _, err := io.ReadFull(c.Rand, secret[:]); err != nil {
			return nil, err
		}
		if link, err = protocol.NewShownLinkSecret(rid, secret); err != nil {
			return nil, err
		}
		shown = protocol.ShownLink(c.CPOrigin, rid, secret)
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
	hostname := strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, display.Sanitize(c.Hostname, protocol.MaxLinkName))
	if hostname == "" {
		hostname = "machine"
	}
	hello, err := link.MachineHello(protocol.MachineKeys{Pub: pub}, hostname)
	if err != nil {
		return nil, err
	}
	var start wire.EnrollmentStartResponse
	err = c.post(ctx, "/v1/enrollments", wire.EnrollmentStartRequest{
		DevicePub: protocol.EncodeBase64URL(pub[:]), RID: protocol.EncodeBase64URL(link.RID[:]), Shown: shown != "",
		Platform: c.Platform, MAC: protocol.EncodeBase64URL(hello.MAC), Sealed: protocol.EncodeBase64URL(hello.Sealed),
	}, http.StatusCreated, "enrollment.start.response", &start)
	var p *problemError
	switch {
	case errors.As(err, &p) && p.code == "not_found":
		return nil, ErrExpired
	case errors.As(err, &p) && p.code == "conflict":
		return nil, ErrUsed
	case err != nil:
		return nil, err
	}
	challenge, err := protocol.DecodeBase64URL(start.EnrollChallenge)
	if err != nil || len(challenge) != 32 {
		return nil, fmt.Errorf("enroll: bad enroll_challenge")
	}
	code, err := protocol.ShortCode(pub[:])
	if err != nil {
		return nil, err
	}
	if shown != "" {
		c.show(shown, code)
	} else {
		fmt.Fprintf(c.Out, "Code: %s\n", code)
		fmt.Fprintln(c.Out, "Press Add in the browser that made this line.")
	}
	reply, err := c.poll(ctx, start)
	if err != nil {
		return nil, err
	}
	mac, err1 := protocol.DecodeBase64URL(reply.MAC)
	sealed, err2 := protocol.DecodeBase64URL(reply.Sealed)
	if err1 != nil || err2 != nil {
		return nil, ErrTampered
	}
	// From here on every value is the browser's own, authenticated with the secret.
	in, err := link.OpenReply(hello.Keys, protocol.LinkReply{MAC: mac, Sealed: sealed})
	if err != nil {
		return nil, ErrTampered
	}
	en := in.Enrol
	msg, err := protocol.EnrollConfirm{
		CPOrigin: c.CPOrigin, EnrollmentID: start.EnrollmentID, DevicePub: pub, EnrollChallenge: [32]byte(challenge),
		Decision: protocol.DecisionAccept, TenantID: en.Tenant, OwnerUserID: en.Owner,
	}.Encode()
	if err != nil {
		return nil, fmt.Errorf("enroll: %w", err)
	}
	// Sent once: the CP consumes the enrollment atomically; a lost response means enrolling again.
	var res wire.EnrollmentConfirmResponse
	if err := c.post(ctx, "/v1/enrollments/confirm", wire.EnrollmentConfirmRequest{
		DeviceCode: start.DeviceCode, Decision: protocol.DecisionAccept, Sig: protocol.EncodeBase64URL(key.Sign(msg)),
	}, http.StatusOK, "enrollment.confirm.response", &res); err != nil {
		return nil, err
	}
	// Only the machine and owner the browser named, which the person carried the secret to, and
	// as a new machine: key version 1. A higher one would claim to replace a machine's key.
	if res.MachineID != en.MachineID || res.KeyVersion != en.KeyVersion || res.KeyVersion != 1 ||
		res.Owner != (wire.Principal{Iss: c.CPOrigin, Sub: en.Owner, Ten: en.Tenant}) {
		return nil, ErrMismatch
	}
	name := display.Sanitize(in.Name, protocol.MaxLinkName)
	if name == "" {
		name = "a browser"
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
	if _, err := state.Create(c.Dir.Path()); err != nil {
		return nil, err
	}
	// A lock left from an earlier enrollment is that account's, and its passkeys may be another's.
	if err := gate.Forget(c.Dir); err != nil {
		return nil, err
	}
	// The secret is known to that account's browsers: the engine
	// makes a new one when it starts.
	if err := c.Dir.Remove(devstate.SecretFile); err != nil {
		return nil, err
	}
	// Before the enrollment, without which the engine does not start: there is no moment at which
	// this machine admits anybody without the lock.
	if en.Lock != nil {
		if err := gate.Join(c.Dir, en.Lock.ID, en.Lock.Head); err != nil {
			return nil, err
		}
	}
	if err := c.Dir.SaveEnrollment(e); err != nil {
		return nil, err
	}
	return &Result{Enrollment: e, Browser: name, Account: display.Sanitize(res.Account, 254), Locked: en.Lock != nil}, nil
}

// The link and its QR code, on the terminal only: no log or pipe gets them.
func (c *Config) show(link, code string) {
	fmt.Fprintf(c.TTY, "\n%s\n\n    %s\n\n", ShownWarning, link)
	if picture, err := qr.Encode(link); err == nil {
		fmt.Fprint(c.TTY, picture.Terminal())
	}
	fmt.Fprintf(c.TTY, "\nCode: %s\n", code)
	fmt.Fprintln(c.TTY, "Waiting for a browser to add this machine. The link works once, for 10 minutes.")
}

// What the terminal says once the machine is added: who added it and how to undo it.
func (r *Result) Lines() []string {
	who := fmt.Sprintf("Added to Lem by %s", r.Browser)
	// The account's name is the control plane's word, not something the secret proves.
	if r.Account != "" {
		who += ", account " + r.Account + ", as the service reports it"
	}
	lock := "Lock is not on for this machine."
	if r.Locked {
		lock = "Lock is on for this machine."
	}
	return []string{who + ".", lock, "Not you? Take this machine back at once: " + Undo}
}

func (c *Config) defaults() error {
	if c.HTTP == nil {
		tc, err := tlstrust.ClientConfig()
		if err != nil {
			return err
		}
		c.HTTP = &http.Client{
			Timeout:       30 * time.Second,
			Transport:     &http.Transport{TLSClientConfig: tc, Proxy: http.ProxyFromEnvironment},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	if c.Sleep == nil {
		c.Sleep = sleep
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.Rand == nil {
		c.Rand = rand.Reader
	}
	if c.Out == nil {
		c.Out = io.Discard
	}
	return nil
}

func (c *Config) poll(ctx context.Context, start wire.EnrollmentStartResponse) (*wire.LinkReplyResponse, error) {
	interval := time.Duration(start.Interval) * time.Second
	deadline := c.Now().Add(time.Duration(start.ExpiresIn) * time.Second)
	for {
		var out wire.LinkReplyResponse
		err := c.post(ctx, "/v1/enrollments/reply", wire.EnrollmentReplyRequest{DeviceCode: start.DeviceCode},
			http.StatusOK, "link.reply.response", &out)
		var p *problemError
		switch {
		case err == nil:
			return &out, nil
		case errors.As(err, &p) && p.code == "authorization_pending":
		case errors.As(err, &p) && p.code == "not_found":
			return nil, ErrTimeout
		default:
			return nil, err
		}
		if !c.Now().Before(deadline) {
			return nil, ErrTimeout
		}
		if err := c.Sleep(ctx, interval); err != nil {
			return nil, err
		}
	}
}

type problemError struct{ code string }

func (p *problemError) Error() string { return "enroll: control plane: " + p.code }

func (c *Config) post(ctx context.Context, path string, body any, want int, name string, out any) error {
	var b []byte
	if body != nil {
		var err error
		if b, err = wire.Encode(wire.ChanHTTP, body); err != nil {
			return fmt.Errorf("enroll: %w", err)
		}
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
	if out == nil {
		return nil
	}
	v, err := wire.Decode(wire.ChanHTTP, name, raw)
	if err != nil {
		return fmt.Errorf("enroll: %s: %w", path, err)
	}
	switch o := out.(type) {
	case *wire.EnrollmentStartResponse:
		*o = *v.(*wire.EnrollmentStartResponse)
	case *wire.LinkReplyResponse:
		*o = *v.(*wire.LinkReplyResponse)
	case *wire.EnrollmentConfirmResponse:
		*o = *v.(*wire.EnrollmentConfirmResponse)
	case *wire.MachineLeaveChallengeResponse:
		*o = *v.(*wire.MachineLeaveChallengeResponse)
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
