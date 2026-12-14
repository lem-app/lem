package auth

import (
	"crypto/sha256"
	"crypto/subtle"
)

type PINAuth struct {
	// A fixed-width hash, so the constant-time compare leaks neither timing nor length.
	pinHash [32]byte
	set     bool
}

// nil for an empty PIN: no auth required.
func New(pin string) *PINAuth {
	if pin == "" {
		return nil
	}
	return &PINAuth{pinHash: sha256.Sum256([]byte(pin)), set: true}
}

func (a *PINAuth) Required() bool {
	return a != nil && a.set
}

func (a *PINAuth) Verify(attempt string) bool {
	if a == nil {
		return false
	}
	got := sha256.Sum256([]byte(attempt))
	return subtle.ConstantTimeCompare(a.pinHash[:], got[:]) == 1
}
