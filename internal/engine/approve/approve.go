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
	ErrNeedTTY  = errors.New("approve: no terminal to ask on: run it in a terminal, or pass --expect-fingerprint with the fingerprint the browser shows")
	ErrExpect   = errors.New("approve: the browser's fingerprint is not the one given with --expect-fingerprint; nothing was changed")
)

// What the terminal says when the token's browser is not on the roster this machine holds.
const UnknownBrowser = "This token is from a browser this machine does not know. A real Lem page never asks for this unless you have lost every browser."

type Config struct {
	Dir      *devstate.Dir
	Token    string
	Replace  bool
	Hostname string
	// Unattended: approve without asking, only a browser with exactly this fingerprint.
	ExpectFingerprint string

	In          io.Reader
	Out         io.Writer
	Interactive bool
	Flush       func()

	HTTP  *http.Client
	Sleep func(ctx context.Context, d time.Duration) error
	Now   func() time.Time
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
	if c.ExpectFingerprint == "" && !c.Interactive {
		return Result{}, ErrNeedTTY
	}
	// Replacing the roster is never done without a person at this terminal.
	if c.Replace && !c.Interactive {
		return Result{}, ErrNeedTTY
	}
	if err := c.defaults(); err != nil {
		return Result{}, err
	}
	prev, err := c.Dir.LoadTrust()
	switch {
	case errors.Is(err, devstate.ErrNotExist):
		prev = nil
	case err != nil:
		return Result{}, err
	case prev.MachineID != enr.MachineID:
		prev = nil // pinned for an enrollment this machine no longer has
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

	next := devstate.NewTrust(enr.MachineID, in.Head, map[protocol.DeviceID]string{in.Device: res.Name})
	known := false
	if prev != nil {
		ph, err := prev.Head()
		if err != nil {
			return Result{}, err
		}
		_, member := ph.Member(in.Device)
		known = member && ph.Root == in.Head.Root
		if known && ph.Seq == in.Head.Seq && ph.Hash == in.Head.Hash {
			res.Already = true
			fmt.Fprintf(c.Out, "%s (%s) is already approved on this machine.\n", res.Name, res.Fingerprint)
			return res, nil
		}
		// The same root at another head is a roster this engine cannot follow yet; it is
		// treated as any other roster this machine does not hold.
		known = false
	}
	if prev != nil && !known {
		if !c.Replace {
			fmt.Fprintln(c.Out, UnknownBrowser)
			return Result{}, ErrUnknown
		}
		fmt.Fprintln(c.Out, "\nThis machine will stop admitting every browser it knows:")
		for _, m := range prev.Members {
			name := display.Sanitize(m.Name, protocol.MaxLinkName)
			if name == "" {
				name = "a browser"
			}
			fmt.Fprintf(c.Out, "  - %s (%s)\n", name, memberFingerprint(m))
		}
		fmt.Fprintln(c.Out, "and admit only:")
		c.show(res)
		fmt.Fprintln(c.Out, "Their open terminals and apps on this machine close.")
		if !c.ask("Type replace to go on: ", "replace") {
			return Result{}, ErrDeclined
		}
		next.Replaces(prev, c.Now().UnixMilli())
		res.Replaced = true
	} else {
		fmt.Fprintln(c.Out, "\nThis browser will be able to open this machine's terminals and apps:")
		c.show(res)
		fmt.Fprintln(c.Out, "Lem shows the same name and fingerprint beside the line you copied.")
		switch {
		case c.ExpectFingerprint != "":
			if c.ExpectFingerprint != res.Fingerprint {
				return Result{}, ErrExpect
			}
		case !c.ask("Type yes to approve it: ", "yes"):
			return Result{}, ErrDeclined
		}
	}
	if err := c.Dir.SaveTrust(next); err != nil {
		return Result{}, err
	}
	return res, nil
}

func memberFingerprint(m devstate.TrustMember) string {
	pub, err := protocol.DecodeBase64URL(m.Sig)
	if err != nil {
		return "?"
	}
	id, err := protocol.DeviceIDOf(pub)
	if err != nil {
		return "?"
	}
	return id.Fingerprint()
}

func (c *Config) show(r Result) {
	fmt.Fprintf(c.Out, "  browser:     %s\n", r.Name)
	fmt.Fprintf(c.Out, "  fingerprint: %s\n", r.Fingerprint)
}

// Typed-ahead input is discarded first, and only the exact word counts.
func (c *Config) ask(prompt, word string) bool {
	if !c.Interactive || c.In == nil {
		return false
	}
	if c.Flush != nil {
		c.Flush()
	}
	fmt.Fprint(c.Out, prompt)
	line, err := bufio.NewReaderSize(io.LimitReader(c.In, 64), 64).ReadString('\n')
	if err != nil && !(errors.Is(err, io.EOF) && line != "") {
		return false
	}
	return strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r") == word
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
