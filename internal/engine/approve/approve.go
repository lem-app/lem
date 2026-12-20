// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// lem approve: the one way a browser comes to be admitted by this machine. The token carries a
// secret that reached this terminal through the person, not through any server, and everything
// this command believes about the browser is authenticated with it. The control plane only
// carries the two messages; what it could do is drop them.
package approve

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

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var (
	ErrNotEnrolled = errors.New("approve: this machine is not enrolled yet: run lem enroll first")
	ErrToken       = errors.New("approve: that is not a token from Lem: copy the whole lem approve line the browser shows")
	ErrExpired     = errors.New("approve: this token is no longer valid: ask the browser for a new line and run that one")
	ErrUsed        = errors.New("approve: this token was already used: ask the browser for a new line and run that one")
	ErrTimeout     = errors.New("approve: the browser did not answer in time: keep its Link this machine window open and run a new line")
	// The relay changed something, or the token is another's.
	ErrTampered = errors.New("approve: the browser's answer did not check out against this token; nothing was changed")
	ErrUnknown  = errors.New("approve: this token is from a browser this machine does not know")
	ErrDeclined = errors.New("approve: not approved; nothing was changed")
	ErrMismatch = errors.New("approve: that is not the fingerprint of the browser that answered; nothing was changed. If the fingerprint you typed is the one your browser shows, the line you ran came from somewhere else")
	ErrNeedTTY  = errors.New("approve: no terminal to ask on: run it in a terminal, or pass --expect-key with the browser's whole key name")
	ErrExpect   = errors.New("approve: the browser's key is not the one given with --expect-key; nothing was changed")
	ErrChanged  = errors.New("approve: this machine's approved browsers changed while you were answering; nothing was changed. Run the line again")
)

// What the terminal says when the token's browser is not on the roster this machine holds.
const UnknownBrowser = `This token is from a browser that none of this machine's approved browsers added.
To use another browser, open Lem in a browser this machine already admits and choose Add browser: that needs nothing here.
Only if you no longer have any of them: run the line again with --replace. That drops them all.`

type Config struct {
	Dir      *devstate.Dir
	Token    string
	Replace  bool
	Hostname string
	// Unattended: approve without asking, only the browser whose whole key name this is, in
	// base64url. Never the short fingerprint: with no person to compare, all of the key decides.
	ExpectKey string

	In          io.Reader
	Out         io.Writer
	Interactive bool
	Flush       func()

	HTTP  *http.Client
	Sleep func(ctx context.Context, d time.Duration) error
	Now   func() time.Time

	in *bufio.Reader
}

const (
	pollEvery   = time.Second
	waitAtMost  = 10 * time.Minute
	maxResponse = 128 << 10
)

// Result says what Run did, for the caller's last line.
type Result struct {
	Name        string
	Fingerprint string
	Already     bool
	Replaced    bool
}

func Run(ctx context.Context, c Config) (Result, error) {
	enr, err := c.Dir.LoadEnrollment()
	if errors.Is(err, devstate.ErrNotExist) {
		return Result{}, ErrNotEnrolled
	}
	if err != nil {
		return Result{}, err
	}
	key, err := c.Dir.LoadKey()
	if err != nil {
		return Result{}, err
	}
	link, err := protocol.ParseLinkToken(strings.TrimSpace(c.Token))
	if err != nil {
		return Result{}, ErrToken
	}
	if c.ExpectKey == "" && !c.Interactive {
		return Result{}, ErrNeedTTY
	}
	// Replacing the roster is never done without a person at this terminal.
	if c.Replace && !c.Interactive {
		return Result{}, ErrNeedTTY
	}
	if err := c.defaults(); err != nil {
		return Result{}, err
	}
	hostname := display.Sanitize(c.Hostname, protocol.MaxLinkName)
	if hostname == "" {
		hostname = "machine"
	}
	hello, err := link.MachineHello(protocol.MachineKeys{Pub: key.Public(), MachineID: enr.MachineID, KeyVersion: enr.KeyVersion}, hostname)
	if err != nil {
		return Result{}, err
	}
	rid := protocol.EncodeBase64URL(link.RID[:])
	err = c.post(ctx, enr.CPOrigin, "/v1/link/hello", wire.LinkHelloRequest{
		RID: rid, Kind: hello.Kind, Keys: protocol.EncodeBase64URL(hello.Keys),
		MAC: protocol.EncodeBase64URL(hello.MAC), Sealed: protocol.EncodeBase64URL(hello.Sealed),
	}, http.StatusNoContent, nil)
	if err != nil {
		return Result{}, known(err)
	}
	fmt.Fprintln(c.Out, "Waiting for the browser that showed this line...")
	reply, err := c.poll(ctx, enr.CPOrigin, rid)
	if err != nil {
		return Result{}, known(err)
	}
	mac, err1 := protocol.DecodeBase64URL(reply.MAC)
	sealed, err2 := protocol.DecodeBase64URL(reply.Sealed)
	if err1 != nil || err2 != nil {
		return Result{}, ErrTampered
	}
	// From here on every value is the browser's own, authenticated with the token's secret.
	in, err := link.OpenReply(hello.Keys, protocol.LinkReply{MAC: mac, Sealed: sealed})
	if err != nil {
		return Result{}, ErrTampered
	}
	res := Result{Name: display.Sanitize(in.Name, protocol.MaxLinkName), Fingerprint: in.Device.Fingerprint()}

	prev, how, err := c.held(enr.MachineID, in)
	if err != nil {
		return Result{}, err
	}
	switch how {
	case holdsIt:
		res.Already = true
		fmt.Fprintf(c.Out, "%s (%s) is already approved on this machine.\n", res.Name, res.Fingerprint)
		return res, nil
	case holdsAnother:
		if !c.Replace {
			fmt.Fprintln(c.Out, UnknownBrowser)
			return Result{}, ErrUnknown
		}
		ph, err := prev.Head()
		if err != nil {
			return Result{}, err
		}
		fmt.Fprintln(c.Out, "\nThis machine will stop admitting every browser it knows:")
		for _, m := range ph.Members {
			fmt.Fprintf(c.Out, "  - %s (%s)\n", nameOr(prev.Name(m.ID())), m.ID().Fingerprint())
		}
		fmt.Fprintln(c.Out, "Their open terminals and apps on this machine close. It will admit only:")
		c.show(res.Name, in)
		if err := c.confirm(in.Device); err != nil {
			return Result{}, err
		}
		if !c.ask("Type replace to go on: ", "replace") {
			return Result{}, ErrDeclined
		}
		res.Replaced = true
	default:
		fmt.Fprintln(c.Out, "\nThis browser will be able to open this machine's terminals and apps:")
		c.show(res.Name, in)
		if c.ExpectKey != "" {
			if c.ExpectKey != protocol.EncodeBase64URL(in.Device[:]) {
				return Result{}, ErrExpect
			}
		} else if err := c.confirm(in.Device); err != nil {
			return Result{}, err
		}
	}

	// The person took their time; the engine may have taken a longer roster meanwhile, and
	// another lem approve may have run. Decided again on what is held now, and written with it.
	unlock, err := c.Dir.LockTrust()
	if err != nil {
		return Result{}, err
	}
	defer unlock()
	now, again, err := c.held(enr.MachineID, in)
	if err != nil {
		return Result{}, err
	}
	if again != how || (prev != nil) != (now != nil) || (prev != nil && prev.HeadHash() != now.HeadHash()) {
		return Result{}, ErrChanged
	}
	next := devstate.NewTrust(enr.MachineID, in.Roster, map[protocol.DeviceID]string{in.Device: res.Name})
	switch {
	case how == holdsAnother:
		next.Replaces(now, c.Now().UnixMilli())
	case now != nil:
		// The same roster, longer: what this machine recorded of it stays.
		for k, v := range now.Names {
			if _, ok := next.Names[k]; !ok {
				next.Names[k] = v
			}
		}
		next.Replaced, next.Forks = now.Replaced, now.Forks
	}
	if err := c.Dir.SaveTrust(next); err != nil {
		return Result{}, err
	}
	return res, nil
}

const (
	holdsNone = iota
	// The token's roster continues the one held: browsers already approved made every entry
	// that is new.
	holdsEarlier
	// The roster held has the token's browser on it and is at least as long.
	holdsIt
	holdsAnother
)

// How the roster this machine holds stands to the one the token's browser sent.
func (c *Config) held(machineID string, in protocol.LinkInitiator) (*devstate.Trust, int, error) {
	prev, err := c.Dir.LoadTrust()
	switch {
	case errors.Is(err, devstate.ErrNotExist):
		return nil, holdsNone, nil
	case err != nil:
		return nil, 0, err
	case prev.MachineID != machineID:
		return nil, holdsNone, nil // pinned for an enrollment this machine no longer has
	}
	var held protocol.PinnedRoster
	if err := held.Pin(prev.Roster); err != nil {
		return nil, 0, err
	}
	var theirs protocol.PinnedRoster
	if err := theirs.Pin(in.Roster); err != nil {
		return nil, 0, err
	}
	switch {
	case held.Holds(in.Roster):
		return prev, holdsIt, nil
	case theirs.Holds(prev.Roster):
		return prev, holdsEarlier, nil
	}
	return prev, holdsAnother, nil
}

func nameOr(name string) string {
	if name = display.Sanitize(name, protocol.MaxLinkName); name == "" {
		return "a browser"
	}
	return name
}

// The browser by the name it gave itself, and every other browser its roster brings: approving
// one approves them all, so the terminal says so. The fingerprint of the browser itself is not
// printed before the person has typed it.
func (c *Config) show(name string, in protocol.LinkInitiator) {
	fmt.Fprintf(c.Out, "  browser: %s\n", name)
	if n := len(in.Head.Members) - 1; n > 0 {
		fmt.Fprintf(c.Out, "  and the %d other browser(s) it has added to your account:\n", n)
		for _, m := range in.Head.Members {
			if m.ID() != in.Device {
				fmt.Fprintf(c.Out, "    - %s\n", m.ID().Fingerprint())
			}
		}
	}
}

// The person reads the fingerprint off the browser and types it here. The token's secret
// already authenticates the answer; this is the check that the browser in front of them is the
// one that answered, which reading two strings and saying yes does not make anybody do.
func (c *Config) confirm(d protocol.DeviceID) error {
	typed, ok := c.line("Type the fingerprint Lem shows in your browser, beside the line you copied: ")
	if !ok {
		return ErrDeclined
	}
	norm := func(s string) string {
		return strings.ToUpper(strings.NewReplacer("-", "", " ", "", "\t", "").Replace(s))
	}
	if norm(typed) == "" {
		return ErrDeclined
	}
	if norm(typed) != norm(d.Fingerprint()) {
		return ErrMismatch
	}
	return nil
}

// Only the exact word counts.
func (c *Config) ask(prompt, word string) bool {
	line, ok := c.line(prompt)
	return ok && line == word
}

// Typed-ahead input is discarded first. One reader for every question, so what it read past
// one answer is there for the next.
func (c *Config) line(prompt string) (string, bool) {
	if !c.Interactive || c.In == nil {
		return "", false
	}
	if c.Flush != nil {
		c.Flush()
	}
	fmt.Fprint(c.Out, prompt)
	if c.in == nil {
		c.in = bufio.NewReaderSize(io.LimitReader(c.In, 256), 256)
	}
	line, err := c.in.ReadString('\n')
	if err != nil && !(errors.Is(err, io.EOF) && line != "") {
		return "", false
	}
	return strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r"), true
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
	return nil
}

func (c *Config) poll(ctx context.Context, origin, rid string) (*wire.LinkReplyResponse, error) {
	deadline := c.Now().Add(waitAtMost)
	for {
		var out wire.LinkReplyResponse
		err := c.post(ctx, origin, "/v1/link/reply", wire.LinkReplyPollRequest{RID: rid}, http.StatusOK, &out)
		var p *problemError
		switch {
		case err == nil:
			return &out, nil
		case errors.As(err, &p) && p.code == "authorization_pending":
		default:
			return nil, err
		}
		if !c.Now().Before(deadline) {
			return nil, ErrTimeout
		}
		if err := c.Sleep(ctx, pollEvery); err != nil {
			return nil, err
		}
	}
}

type problemError struct{ code string }

func (p *problemError) Error() string { return "approve: control plane: " + p.code }

func known(err error) error {
	var p *problemError
	if errors.As(err, &p) {
		switch p.code {
		case "not_found":
			return ErrExpired
		case "conflict":
			return ErrUsed
		}
	}
	return err
}

func (c *Config) post(ctx context.Context, origin, path string, body any, want int, out *wire.LinkReplyResponse) error {
	b, err := wire.Encode(wire.ChanHTTP, body)
	if err != nil {
		return fmt.Errorf("approve: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+path, bytes.NewReader(b))
	if err != nil {
		return fmt.Errorf("approve: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("approve: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		return fmt.Errorf("approve: %w", err)
	}
	if len(raw) > maxResponse {
		return fmt.Errorf("approve: response over %d bytes", maxResponse)
	}
	if resp.StatusCode != want {
		if v, err := wire.Decode(wire.ChanHTTP, "problem", raw); err == nil {
			return &problemError{code: v.(*wire.Problem).Code}
		}
		return fmt.Errorf("approve: %s: unexpected status %d", path, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	v, err := wire.Decode(wire.ChanHTTP, "link.reply.response", raw)
	if err != nil {
		return fmt.Errorf("approve: %s: %w", path, err)
	}
	*out = *v.(*wire.LinkReplyResponse)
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
