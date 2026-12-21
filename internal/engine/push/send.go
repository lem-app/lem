// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// MaxEndpoint is the most bytes of a subscription's endpoint.
const MaxEndpoint = 512

// Service is the one push service the engine calls, and the origin a token must be for.
const (
	serviceHost = "web.push.apple.com"
	Audience    = "https://" + serviceHost
)

// The most that is read of an answer's body, and of its header.
const (
	maxAnswer       = 4 << 10
	maxAnswerHeader = 8 << 10
)

// A push service answers at once or not at all.
const sendTimeout = 10 * time.Second

// ErrEndpoint is an endpoint the engine does not call.
var ErrEndpoint = errors.New("push: not the push service's endpoint")

// CheckEndpoint says whether raw is an address the engine may send a push to. A page names the
// endpoint and the engine then calls it from inside the owner's network: so it is the push
// service's one host and nothing else, https, the default port, no user, query or fragment.
func CheckEndpoint(raw string) error {
	if len(raw) == 0 || len(raw) > MaxEndpoint {
		return ErrEndpoint
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery ||
		u.Fragment != "" || u.Path == "" || u.Path == "/" || u.Host != serviceHost {
		return ErrEndpoint
	}
	return nil
}

// Result is how the push service answered.
type Result int

const (
	// Delivered to the service, which has it for the browser.
	Delivered Result = iota
	// Gone: the browser's subscription is no more, and is to be forgotten.
	Gone
	// Failed for now, or refused for a reason that says nothing of the subscription.
	Failed
)

type sender struct {
	client *http.Client
	// The longest one send takes, answer and all.
	timeout time.Duration
}

// transport is how the push service is reached; nil is the network.
func newSender(transport http.RoundTripper) *sender {
	if transport == nil {
		transport = dialer()
	}
	return &sender{timeout: sendTimeout, client: &http.Client{
		Transport: transport,
		// The push service has no reason to send the engine elsewhere, and a redirect would be a
		// way past the one host.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func dialer() *http.Transport {
	return &http.Transport{
		// The engine speaks to the push service itself: a proxy named by the environment of
		// whoever started it would be handed every endpoint.
		Proxy:                  nil,
		DialContext:            (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSHandshakeTimeout:    5 * time.Second,
		ResponseHeaderTimeout:  sendTimeout,
		MaxResponseHeaderBytes: maxAnswerHeader,
		ForceAttemptHTTP2:      true,
		MaxIdleConnsPerHost:    2,
		IdleConnTimeout:        90 * time.Second,
	}
}

// send posts one message to one subscription, under the header signed with the subscription's
// own key (authorization). The status is the push service's, for the log.
func (s *sender) send(ctx context.Context, sub Subscription, authorization string, plain []byte, ttl time.Duration) (Result, int) {
	// Checked again here: what is on disk is not trusted to be what the rule of today allows.
	if CheckEndpoint(sub.Endpoint) != nil {
		return Gone, 0
	}
	// A message that cannot be sealed is this machine's failure: it says nothing of whether
	// the browser is still there.
	body, err := Encrypt(rand.Reader, sub.P256DH, sub.Auth, plain)
	if err != nil {
		return Failed, 0
	}
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return Failed, 0
	}
	req.Header.Set("Authorization", authorization)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.Itoa(int(ttl/time.Second)))
	req.Header.Set("Urgency", "high")
	res, err := s.client.Do(req)
	if err != nil {
		return Failed, 0
	}
	defer res.Body.Close()
	// Nothing of the answer's body is used; a little is read so the connection can be kept.
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, maxAnswer))
	switch {
	case res.StatusCode >= 200 && res.StatusCode < 300:
		return Delivered, res.StatusCode
	case res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusGone:
		return Gone, res.StatusCode
	default:
		return Failed, res.StatusCode
	}
}
