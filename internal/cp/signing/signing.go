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

// Package signing is the control plane's permit-signing key and its trust
// anchor set (ADR-0002 §8, §11). The private key lives in a file outside
// the database (§3, Q5), PKCS#8 PEM, mode 0600, owned by the process user,
// checked on every load. The database records each key's kid and public
// key, so a key that was withdrawn can never sign again.
//
// Signing itself is internal/protocol's (SignConnectionPermit,
// SignOperationPermit); this package adds the key custody, the kid, the
// issuer and the anchor set the control channel sends in auth.ok.
//
// There is no rotation (YAGNI, ADR-0002 §2.3 and §14). Replacing the file
// with another key withdraws the old one at the next start, which raises
// every machine's epoch, exactly as §11 describes withdrawal.
package signing

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
)

// Service holds the permit-signing key. Permits come only from the Issue
// functions, whose claims are built from an authorisation decision and the
// signed-in principal, never from request fields; the control channel
// sends Anchors() in auth.ok.
type Service interface {
	// KID is the active key's id, the header kid of every permit.
	KID() string
	// Anchors is the current anchor set: kid → raw 32-byte public key.
	// The map is a copy.
	Anchors() map[string][]byte
	// IssueConnection mints a connection permit for an allowed
	// authz.MachineConnect decision (issue.go).
	IssueConnection(ctx context.Context, p auth.Principal, t authz.Target, req ConnectionRequest, now time.Time) (Issued, error)
	// IssueGuestConnection mints a guest permit for an allowed
	// authz.ShareConnect decision (ADR-0010 §6.2).
	IssueGuestConnection(ctx context.Context, p auth.Principal, t authz.Target, req ConnectionRequest, now time.Time) (Issued, error)
	// IssueOperation mints an operation permit for an allowed
	// authz.MachineOperate decision.
	IssueOperation(ctx context.Context, p auth.Principal, t authz.Target, req OperationRequest, now time.Time) (Issued, error)
}

// KeyStore is the part of the database the service needs.
type KeyStore interface {
	SigningKeys(ctx context.Context) ([]store.SigningKey, error)
	ActivateSigningKey(ctx context.Context, kid string, pub []byte, now time.Time) ([]string, error)
	// LiveSessionBySID lets issuance confirm, at issue time, that the
	// principal's session is still live (review 2, I4).
	LiveSessionBySID(ctx context.Context, sid string, now time.Time) (store.Session, error)
}

// FileSigner is the Service over a key file.
type FileSigner struct {
	keys   KeyStore
	origin string
	kid    string
	pub    []byte
	priv   ed25519.PrivateKey
}

var _ Service = (*FileSigner)(nil)

// Errors from Load.
var (
	ErrKeyFileMissing = errors.New("signing: permit key file is missing but this database has signing keys; refusing to generate a new one")
	ErrKeyFileMode    = errors.New("signing: permit key file must be a regular file, mode 0600 or 0400, owned by this user")
)

// Withdrawn is the kids Load withdrew because another key is now in the
// file; the caller logs them.
type Withdrawn []string

// Load opens the key file at path, generating it only on a database that
// has never recorded a signing key, and makes its key the active one.
func Load(ctx context.Context, path, cpOrigin string, keys KeyStore, now time.Time) (*FileSigner, Withdrawn, error) {
	if err := protocol.ValidateOrigin(cpOrigin); err != nil {
		return nil, nil, fmt.Errorf("signing: %w", err)
	}
	if !filepath.IsAbs(path) {
		return nil, nil, fmt.Errorf("signing: key path %q is not absolute", path)
	}
	if _, err := os.Lstat(path); errors.Is(err, fs.ErrNotExist) {
		known, err := keys.SigningKeys(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("signing: %w", err)
		}
		if len(known) > 0 {
			return nil, nil, ErrKeyFileMissing
		}
		if err := Generate(path); err != nil {
			return nil, nil, err
		}
	} else if err != nil {
		return nil, nil, fmt.Errorf("signing: %w", err)
	}
	priv, err := readKey(path)
	if err != nil {
		return nil, nil, err
	}
	pub := []byte(priv.Public().(ed25519.PublicKey))
	if err := protocol.ValidatePublicKey(pub); err != nil {
		return nil, nil, fmt.Errorf("signing: %w", err)
	}
	s := &FileSigner{keys: keys, origin: cpOrigin, kid: KIDOf(pub), pub: pub, priv: priv}
	withdrawn, err := keys.ActivateSigningKey(ctx, s.kid, pub, now)
	if err != nil {
		return nil, nil, fmt.Errorf("signing: activate %s: %w", s.kid, err)
	}
	return s, withdrawn, nil
}

// KIDOf is a key's id: base64url of the first 16 bytes of SHA-256 of the
// raw public key. It is derived, so the same file always gets the same kid.
func KIDOf(pub []byte) string {
	h := sha256.Sum256(pub)
	return protocol.EncodeBase64URL(h[:16])
}

// Generate writes a new Ed25519 key to path, mode 0600. It never replaces
// an existing file: the key is written to a temporary file in the same
// directory, synced, and hard-linked into place, which fails if path
// appeared meanwhile.
func Generate(path string) error {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return fmt.Errorf("signing: generate: %w", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return fmt.Errorf("signing: encode: %w", err)
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".permit-key-*")
	if err != nil {
		return fmt.Errorf("signing: %w", err)
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return fmt.Errorf("signing: %w", err)
	}
	if err := pem.Encode(tmp, &pem.Block{Type: "PRIVATE KEY", Bytes: der}); err != nil {
		tmp.Close()
		return fmt.Errorf("signing: write: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("signing: sync: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("signing: %w", err)
	}
	if err := os.Link(tmp.Name(), path); err != nil {
		return fmt.Errorf("signing: install key: %w", err)
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync() // best effort: the link is durable on the next sync otherwise
		d.Close()
	}
	return nil
}

// readKey opens the key file once, without following a symlink, and
// checks the descriptor it reads from, so no check-then-use race remains.
func readKey(path string) (ed25519.PrivateKey, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|noFollow, 0)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("signing: %w", err)
		}
		// O_NOFOLLOW on a symlink fails with ELOOP.
		return nil, fmt.Errorf("%w: %s: %v", ErrKeyFileMode, path, err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("signing: %w", err)
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm()&0o077 != 0 || fi.Mode().Perm()&0o400 == 0 || !ownedBySelf(fi) {
		return nil, fmt.Errorf("%w: %s is %v", ErrKeyFileMode, path, fi.Mode())
	}
	raw, err := io.ReadAll(io.LimitReader(f, 64<<10))
	if err != nil {
		return nil, fmt.Errorf("signing: %w", err)
	}
	block, rest := pem.Decode(raw)
	if block == nil || block.Type != "PRIVATE KEY" || len(block.Headers) != 0 || len(trimSpace(rest)) != 0 {
		return nil, fmt.Errorf("signing: %s is not one PKCS#8 PEM block", path)
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("signing: %s: %w", path, err)
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("signing: %s does not hold an Ed25519 key", path)
	}
	return priv, nil
}

func trimSpace(b []byte) []byte {
	for len(b) > 0 && (b[0] == '\n' || b[0] == '\r' || b[0] == ' ' || b[0] == '\t') {
		b = b[1:]
	}
	return b
}

// KID implements Service.
func (s *FileSigner) KID() string { return s.kid }

// Anchors implements Service. The set is the one active key: a withdrawn
// key is never an anchor, and there is no second key without rotation.
func (s *FileSigner) Anchors() map[string][]byte {
	return map[string][]byte{s.kid: append([]byte(nil), s.pub...)}
}

func (s *FileSigner) issuer(iss string) (string, error) {
	if iss != "" && iss != s.origin {
		return "", fmt.Errorf("signing: iss %q is not this control plane's origin", iss)
	}
	return s.origin, nil
}

// signConnection signs claims as given. Unexported: handlers reach the key
// only through the Issue functions.
func (s *FileSigner) signConnection(c protocol.ConnectionClaims, now time.Time) (string, error) {
	iss, err := s.issuer(c.Issuer)
	if err != nil {
		return "", err
	}
	c.Issuer = iss
	return protocol.SignConnectionPermit(c, now, s.kid, s.priv)
}

// signOperation is signConnection for operation permits.
func (s *FileSigner) signOperation(c protocol.OperationClaims, now time.Time) (string, error) {
	iss, err := s.issuer(c.Issuer)
	if err != nil {
		return "", err
	}
	c.Issuer = iss
	return protocol.SignOperationPermit(c, now, s.kid, s.priv)
}
