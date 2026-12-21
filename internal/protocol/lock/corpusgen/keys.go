// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"math/big"
)

// Keys made from their labels: the corpus is the same bytes each time, and no private key stands
// in the repository.

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func hash(b []byte) []byte { h := sha256.Sum256(b); return h[:] }

func stream(label string, n int) []byte {
	var out []byte
	for i := uint32(0); len(out) < n; i++ {
		out = append(out, hash(binary.BigEndian.AppendUint32([]byte("lem lock corpus: "+label), i))...)
	}
	return out[:n]
}

func p256Key(label string) *ecdsa.PrivateKey {
	return must(ecdsa.ParseRawPrivateKey(elliptic.P256(), stream(label, 32)))
}

func point(k *ecdsa.PrivateKey) []byte { return must(k.PublicKey.Bytes()) }

// The top two bits set, so a product of two has exactly twice the bits.
func prime(label string, bits int) *big.Int {
	p := new(big.Int).SetBytes(stream(label, bits/8))
	p.SetBit(p, bits-1, 1).SetBit(p, bits-2, 1).SetBit(p, 0, 1)
	for !p.ProbablyPrime(32) {
		p.Add(p, big.NewInt(2))
	}
	return p
}

func rsaKey(label string, bits int) *rsa.PrivateKey {
	one := big.NewInt(1)
	p, q := prime(label+" p", bits/2), prime(label+" q", bits/2)
	phi := new(big.Int).Mul(new(big.Int).Sub(p, one), new(big.Int).Sub(q, one))
	k := &rsa.PrivateKey{
		PublicKey: rsa.PublicKey{N: new(big.Int).Mul(p, q), E: 65537},
		D:         new(big.Int).ModInverse(big.NewInt(65537), phi),
		Primes:    []*big.Int{p, q},
	}
	k.Precompute()
	if err := k.Validate(); err != nil {
		panic(err)
	}
	return k
}

// A public key of a size alone: nobody holds its private half.
func rsaPublic(label string, bits int) []byte { return rsaPublicWith(rsaModulus(label, bits), 65537) }

func rsaPublicWith(n *big.Int, e int) []byte { return spki(&rsa.PublicKey{N: n, E: e}) }

func rsaModulus(label string, bits int) *big.Int {
	n := new(big.Int).SetBytes(stream(label, bits/8))
	return n.SetBit(n, bits-1, 1).SetBit(n, 0, 1)
}

func spki(pub crypto.PublicKey) []byte { return must(x509.MarshalPKIXPublicKey(pub)) }

type authenticator struct {
	id  []byte
	alg int32
	key crypto.Signer
}

func (a authenticator) entry() passkey {
	return passkey{ID: b64(a.id), Alg: a.alg, Key: b64(spki(a.key.Public())), AddedAt: now - 86400,
		AAGUID: b64(stream("aaguid", 16)), Syncable: a.alg == -7}
}

func (a authenticator) sign(authData, clientData []byte) []byte {
	return must(a.key.Sign(nil, hash(cat(authData, hash(clientData))), crypto.SHA256))
}

func es256(label string) authenticator {
	return authenticator{id: stream(label+" id", 32), alg: -7, key: p256Key(label)}
}

type ecdsaSig struct{ R, S *big.Int }

func parseDER(der []byte) (s ecdsaSig) {
	must(asn1.Unmarshal(der, &s))
	return s
}

// The same signature with S in the half asked for: both verify.
func (s ecdsaSig) half(high bool) ecdsaSig {
	n := elliptic.P256().Params().N
	if (s.S.Cmp(new(big.Int).Rsh(n, 1)) > 0) != high {
		return ecdsaSig{s.R, new(big.Int).Sub(n, s.S)}
	}
	return s
}

func (s ecdsaSig) der() []byte { return must(asn1.Marshal(s)) }

func (s ecdsaSig) raw() []byte {
	out := make([]byte, 64)
	s.R.FillBytes(out[:32])
	s.S.FillBytes(out[32:])
	return out
}
