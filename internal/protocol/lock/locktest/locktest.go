// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package locktest is the owner's side of Lock for tests: passkeys, a browser with a pass, and what
// they sign. It writes the encodings out by itself, so a test does not check the verifier against
// its own code.
package locktest

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"math/big"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	RPID   = "app.lem.test"
	Origin = "https://app.lem.test"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func newKey() *ecdsa.PrivateKey { return must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader)) }

func random(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

type Passkey struct {
	id  []byte
	key *ecdsa.PrivateKey
}

func NewPasskey() *Passkey { return &Passkey{id: random(16), key: newKey()} }

// NewLongPasskey has a credential ID as long as WebAuthn allows.
func NewLongPasskey() *Passkey { return &Passkey{id: random(1023), key: newKey()} }

// Credential is its ID and its private key, for an authenticator that is to hold it.
func (p *Passkey) Credential() (id, pkcs8 []byte, err error) {
	pkcs8, err = x509.MarshalPKCS8PrivateKey(p.key)
	return p.id, pkcs8, err
}

// Impostor is another key that goes by the same credential ID.
func (p *Passkey) Impostor() *Passkey { return &Passkey{id: p.id, key: newKey()} }

func (p *Passkey) Entry() lock.Passkey {
	return lock.Passkey{CredentialID: p.id, Algorithm: lock.ES256, PublicKey: must(x509.MarshalPKIXPublicKey(&p.key.PublicKey)), AddedAt: 1790000000, Syncable: true}
}

// Sign is one touch.
func (p *Passkey) Sign(statement []byte) lock.Signed { return p.SignAt(Origin, statement) }

// SignAt is one on a page of another origin.
func (p *Passkey) SignAt(origin string, statement []byte) lock.Signed {
	challenge := lock.Challenge(statement)
	client := []byte(`{"type":"webauthn.get","challenge":"` + protocol.EncodeBase64URL(challenge[:]) + `","origin":"` + origin + `","crossOrigin":false}`)
	rp := sha256.Sum256([]byte(RPID))
	auth := append(rp[:], 0x05, 0, 0, 0, 0)
	ch := sha256.Sum256(client)
	sum := sha256.Sum256(append(append([]byte(nil), auth...), ch[:]...))
	return lock.Signed{Statement: statement, Assertion: lock.Assertion{CredentialID: p.id, AuthenticatorData: auth, ClientDataJSON: client,
		Signature: must(ecdsa.SignASN1(rand.Reader, p.key, sum[:]))}}
}

// Browser is one browser's key, and the pass it holds.
type Browser struct {
	key  *ecdsa.PrivateKey
	Pass lock.Signed
}

func NewBrowser() *Browser { return &Browser{key: newKey()} }

func (b *Browser) sign(msg []byte) []byte {
	sum := sha256.Sum256(msg)
	r, s, err := ecdsa.Sign(rand.Reader, b.key, sum[:])
	if err != nil {
		panic(err)
	}
	n := elliptic.P256().Params().N
	if s.Cmp(new(big.Int).Rsh(n, 1)) > 0 {
		s.Sub(n, s)
	}
	return append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
}

// Lock is one lock as its owner's browser holds it.
type Lock struct {
	ID      [32]byte
	Account string
	Genesis []byte
	First   lock.Signed
	Changes []lock.Signed
	State   lock.State
}

func (l *Lock) Head() [32]byte { return must(l.State.Head()) }

func (l *Lock) pass(b *Browser, epoch [32]byte, from, to time.Time) lock.Pass {
	return lock.Pass{LockID: l.ID, AccountID: l.Account, BrowserKey: must(b.key.PublicKey.Bytes()), IssuedAt: uint64(from.Unix()),
		NotAfter: uint64(to.Unix()), Epoch: epoch}
}

// New turns Lock on in browser b with passkey p, whose pass lasts as long.
func New(account string, p *Passkey, b *Browser, now time.Time, life time.Duration, others ...*Passkey) *Lock {
	gk := newKey()
	pub := must(gk.PublicKey.Bytes())
	l := &Lock{Account: account, ID: sha256.Sum256(append(append([]byte(lock.DomainLockID), 0), pub...))}
	set := []lock.Passkey{p.Entry()}
	for _, o := range others {
		set = append(set, o.Entry())
	}
	f := lock.First{LockID: l.ID, AccountID: account, RPID: RPID, Origins: []string{Origin}, Passkeys: set, Pass: l.pass(b, l.ID, now, now.Add(life))}
	l.First = p.Sign(must(f.Encode()))
	ch := lock.Challenge(l.First.Statement)
	l.Genesis = append(pub, (&Browser{key: gk}).sign(append(append([]byte(lock.DomainGenesis), 0), ch[:]...))...)
	b.Pass = l.First
	t := lock.Trust{LockID: l.ID, AccountID: account, Seq: 1, Epoch: l.ID, Locked: true, RPID: RPID, Origins: []string{Origin}, Passkeys: set}
	// A State's encoding is a Change's under another tag.
	enc := must(lock.Change{Trust: t}.Encode())
	raw := append(append([]byte(lock.DomainState), 0), enc[len(lock.DomainChange)+1:]...)
	head := sha256.Sum256(append(append([]byte(lock.DomainHead), 0), raw...))
	l.State = must(lock.Start(l.ID, l.First, l.Genesis, nil, head))
	return l
}

// Grant has passkey p sign a pass for b.
func (l *Lock) Grant(p *Passkey, b *Browser, from time.Time, life time.Duration) {
	b.Pass = p.Sign(must(l.pass(b, l.State.Trust().Epoch, from, from.Add(life)).Encode()))
}

// Next is the Change bend makes, signed by p and not yet applied.
func (l *Lock) Next(p *Passkey, bend func(*lock.Trust)) lock.Signed {
	t := l.State.Trust()
	t.Seq, t.Prev = t.Seq+1, l.Head()
	bend(&t)
	return p.Sign(must(lock.Change{Trust: t}.Encode()))
}

// NextWithPass is the same with a pass for b in it, from one touch, and b holds it.
func (l *Lock) NextWithPass(p *Passkey, b *Browser, now time.Time, life time.Duration, bend func(*lock.Trust)) lock.Signed {
	t := l.State.Trust()
	t.Seq, t.Prev = t.Seq+1, l.Head()
	bend(&t)
	b.Pass = p.Sign(must(lock.ChangeWithPass{Change: lock.Change{Trust: t}, Pass: l.pass(b, t.Epoch, now, now.Add(life))}.Encode()))
	return b.Pass
}

// Adopt takes a Change somebody signed.
func (l *Lock) Adopt(s lock.Signed) {
	l.State = must(l.State.Apply(s))
	l.Changes = append(l.Changes, s)
}

func (l *Lock) Change(p *Passkey, bend func(*lock.Trust)) lock.Signed {
	s := l.Next(p, bend)
	l.State = must(l.State.Apply(s))
	l.Changes = append(l.Changes, s)
	return s
}

func NewEpoch(t *lock.Trust) { _, _ = rand.Read(t.Epoch[:]) }
func TurnOff(t *lock.Trust)  { t.Locked = false }
func Add(p *Passkey) func(*lock.Trust) {
	return func(t *lock.Trust) { t.Passkeys = append(t.Passkeys, p.Entry()) }
}

// Remove takes the new epoch that a removal must have.
func Remove(i int) func(*lock.Trust) {
	return func(t *lock.Trust) {
		NewEpoch(t)
		t.Passkeys = append(t.Passkeys[:i:i], t.Passkeys[i+1:]...)
	}
}

// Name names passkey i under the lock's names key, and gives a lock from before names that key.
func Name(key [32]byte, i int, name string) func(*lock.Trust) {
	return func(t *lock.Trust) {
		t.NamesKeyID = lock.NamesKeyID(t.LockID, key)
		padded, nonce := make([]byte, 64), random(12)
		copy(padded, name)
		p := &t.Passkeys[i]
		data := binary.BigEndian.AppendUint32(lp(append(append([]byte(lock.DomainLabel), 0), t.LockID[:]...), string(p.CredentialID)), uint32(p.Algorithm))
		g := must(cipher.NewGCM(must(aes.NewCipher(key[:]))))
		p.SealedName = g.Seal(nonce, nonce, padded, lp(data, string(p.PublicKey)))
	}
}

// Roster is the list of the owner's machines in the epoch in force, as given: out of order or too long too.
func (l *Lock) Roster(p *Passkey, seq uint32, machines ...lock.RosterMachine) lock.Signed {
	epoch := l.State.Trust().Epoch
	b := lp(append(append([]byte(lock.DomainRoster), 0), l.ID[:]...), l.Account)
	b = append(binary.BigEndian.AppendUint32(append(b, epoch[:]...), seq), byte(len(machines)))
	for _, m := range machines {
		b = lp(binary.BigEndian.AppendUint32(lp(b, m.ID), m.KeyVersion), m.KeyAlg)
		b = append(b, m.KeyID[:]...)
	}
	return p.Sign(b)
}

func Text(s lock.Signed) string { return protocol.EncodeBase64URL(must(s.Encode())) }

func Take(head [32]byte, changes ...lock.Signed) wire.LockTake {
	t := wire.LockTake{Head: protocol.EncodeBase64URL(head[:]), Changes: []string{}}
	for _, c := range changes {
		t.Changes = append(t.Changes, Text(c))
	}
	return t
}

func (l *Lock) StartArgs() wire.LockStartArgs {
	head := l.Head()
	return wire.LockStartArgs{LockID: protocol.EncodeBase64URL(l.ID[:]), Head: protocol.EncodeBase64URL(head[:]), Genesis: protocol.EncodeBase64URL(l.Genesis)}
}

func lp(b []byte, v string) []byte {
	return append(binary.BigEndian.AppendUint16(b, uint16(len(v))), v...)
}

func (l *Lock) message(domain string, b *Browser, m lock.Machine, head [32]byte) []byte {
	msg := append([]byte(domain), 0)
	msg = lp(lp(lp(msg, m.CPOrigin), l.Account), m.MachineID)
	msg = binary.BigEndian.AppendUint32(msg, m.KeyVersion)
	pass := lock.Challenge(b.Pass.Statement)
	return append(append(msg, head[:]...), pass[:]...)
}

// The three proofs, each as what a browser shows with its pass, not yet sealed.

func (l *Lock) Connection(b *Browser, p lock.ConnectionProof) []byte {
	m := lp(l.message(lock.DomainConnection, b, p.Machine, p.Head), p.ConnectionID)
	m = lp(lp(append(m, p.PermitHash[:]...), p.Resource), p.Action)
	return b.shown(p.Head, append(append(m, p.HostFingerprint[:]...), p.BrowserFingerprint[:]...))
}

func (l *Lock) Operation(b *Browser, p lock.OperationProof) []byte {
	m := append(l.message(lock.DomainOperation, b, p.Machine, p.Head), p.RequestHash[:]...)
	return b.shown(p.Head, binary.BigEndian.AppendUint64(lp(m, p.Key), p.NotAfter))
}

func (l *Lock) Secret(b *Browser, p lock.SecretProof) []byte {
	return b.shown(p.Head, append(l.message(lock.DomainSecret, b, p.Machine, p.Head), p.RequestHash[:]...))
}

func (b *Browser) shown(head [32]byte, msg []byte) []byte {
	return append(append(append([]byte{1}, head[:]...), b.sign(msg)...), must(b.Pass.Encode())...)
}

// Tab is a tab on a resource's own origin: a key, and what the pass's browser signed for it.
type Tab struct {
	b          *Browser
	delegated  []byte
	delegation []byte
}

// Delegate lets a tab open one resource under b's pass.
func (l *Lock) Delegate(b *Browser, m lock.MachineIdentity, resource, action string) *Tab {
	t := &Tab{b: NewBrowser()}
	pub := string(must(t.b.key.PublicKey.Bytes()))
	// The machine's key stands where a proof has the head.
	t.delegated = lp(lp(lp(l.message(lock.DomainDelegation, b, m.Machine, m.Key), resource), action), pub)
	t.delegation = lp(append([]byte(lock.DomainDelegated), 0), string(must(b.Pass.Encode())))
	t.delegation = lp(lp(t.delegation, pub), string(b.sign(t.delegated)))
	return t
}

// Connection is what the tab shows, not yet sealed.
func (t *Tab) Connection(p lock.ConnectionProof) []byte {
	d := lock.Challenge(t.delegated)
	m := lp(append(append([]byte(lock.DomainTab), 0), d[:]...), p.ConnectionID)
	m = append(append(append(m, p.PermitHash[:]...), p.HostFingerprint[:]...), p.BrowserFingerprint[:]...)
	return append(append([]byte{2}, t.b.sign(m)...), t.delegation...)
}

// JoinTake is a chain from its first statement, for a machine that has only its ID.
func (l *Lock) JoinTake(head [32]byte, changes ...lock.Signed) wire.LockTake {
	t := Take(head, changes...)
	t.First, t.Genesis = Text(l.First), protocol.EncodeBase64URL(l.Genesis)
	return t
}
