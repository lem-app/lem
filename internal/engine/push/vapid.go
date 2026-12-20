// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"errors"
	"time"
)

// A token says for how long its holder may send (RFC 8292). The push service asks that one is
// not made more often than hourly: each is used for an hour and is good for another after.
const (
	tokenLife  = 2 * time.Hour
	tokenReuse = time.Hour
)

var errKey = errors.New("push: not a P-256 private key")

// signingKey reads the key a page made for its subscription: the 32 bytes of a P-256 scalar.
// The second answer is its public half as the push service is shown it.
func signingKey(d []byte) (*ecdsa.PrivateKey, string, error) {
	if len(d) != 32 {
		return nil, "", errKey
	}
	// Refuses zero and anything not below the curve's order.
	k, err := ecdh.P256().NewPrivateKey(d)
	if err != nil {
		return nil, "", errKey
	}
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		return nil, "", errKey
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, "", errKey
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, "", errKey
	}
	return key, b64.EncodeToString(k.PublicKey().Bytes()), nil
}

// authorization is the header a send goes under: a token signed with the subscription's own
// key, which names the push service, an expiry and the site, and the key's public half. Nobody
// but the page that made the key and the machines it gave it to can make one.
func authorization(d []byte, origin string, now time.Time) (string, error) {
	key, public, err := signingKey(d)
	if err != nil {
		return "", err
	}
	claims, err := json.Marshal(struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}{Audience, now.Add(tokenLife).Unix(), origin})
	if err != nil {
		return "", err
	}
	signed := b64.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + b64.EncodeToString(claims)
	sum := sha256.Sum256([]byte(signed))
	r, s, err := ecdsa.Sign(rand.Reader, key, sum[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + signed + "." + b64.EncodeToString(sig) + ", k=" + public, nil
}
