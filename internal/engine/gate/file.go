// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
)

const (
	File = "lock.json"
	// Written once the first File is safely down and never removed, so that a File gone missing
	// is known from one that never was.
	markerFile = "lock.exists"
	usedFile   = "lock-used.json"
	guardFile  = "lock.guard"

	// FileSchema is what the installer compares before it goes back to an older engine, which
	// would know nothing of Lock and admit anybody. NamesSchema holds the names of a lock's passkeys,
	// and a lock is written in it from its first one on. RosterSchema holds the list of the machines in
	// the owner's network.
	FileSchema   = 1
	NamesSchema  = 2
	RosterSchema = 3

	maxFile = 64 << 20
)

// The file: the content as one JSON value, and the hash of its bytes, so that a file cut short,
// changed or written by hand is not taken for a lock.
type sealedFile struct {
	Schema  int             `json:"schema"`
	SHA256  string          `json:"sha256"`
	Content json.RawMessage `json:"content"`
}

type content struct {
	// Every lock turned off here or forgotten, for ever: none is started again.
	Ended []string `json:"ended"`
	// The operation secret this machine must be at or past. It is raised in the same write as what
	// makes a new secret necessary, so a crash before the secret itself is replaced is made good
	// when the file is next read.
	SecretEpoch uint32 `json:"secret_epoch"`
	Chain       *chain `json:"chain,omitempty"`
	// Set until the chain reaches the state this machine was added with. Until then nobody comes in:
	// a chain cut short before it could still trust a passkey that was removed.
	Joining *joining `json:"joining,omitempty"`
	// The shares good under the lock ID and epoch in force, each until it ends, in milliseconds, and
	// those that ended, for a day. A share that is not here admits nobody, whoever added it and whether
	// Lock is on now or not.
	Shares map[string]int64 `json:"shares,omitempty"`
	// The secret's epoch when every share was last ended: a guest let in before it is out.
	SharesFrom uint32 `json:"shares_from,omitempty"`
	// What the passkeys' names are sealed under, only while Lock is on: with it off, whoever the
	// control plane sends is given the operation secret, and this with it.
	NamesKey string `json:"names_key,omitempty"`
	// As the passkey signed it. Its sequence is the highest seen in the epoch in force.
	Roster string `json:"roster,omitempty"`
}

// The first that can hold it, so that a machine whose lock has no names, or that has no roster, can go
// back to an engine from before them.
func (c content) schema() int {
	if c.Roster != "" {
		return RosterSchema
	}
	if c.NamesKey != "" || c.Chain != nil && c.Chain.named() {
		return NamesSchema
	}
	return FileSchema
}

// The lock this machine was added with: its ID and head, from the browser that added it.
type joining struct {
	LockID string `json:"lock_id"`
	Head   string `json:"head"`
}

// Whether passes are asked for.
func (c content) on(b built) bool {
	return c.Joining != nil || c.Chain != nil && b.state.Locked()
}

// The lock this machine is on, was on or waits for.
func (c content) lockID() string {
	switch {
	case c.Joining != nil:
		return c.Joining.LockID
	case c.Chain != nil:
		return c.Chain.LockID
	}
	return ""
}

// The chain is kept once Lock is off, for the owner's other machines that have yet to hear of it.
type chain struct {
	LockID  string   `json:"lock_id"`
	Genesis string   `json:"genesis"`
	First   string   `json:"first"`
	Changes []string `json:"changes"`
	Head    string   `json:"head"`
	// When this machine took the lock, in Unix seconds by its own clock, for a person at the machine
	// to tell whether that was their doing. Nothing is decided on it.
	Since int64 `json:"since"`
}

// Whether the lock's statements hold names. Once one does, so does each after it.
func (c *chain) named() bool {
	s := c.First
	if n := len(c.Changes); n > 0 {
		s = c.Changes[n-1]
	}
	signed, err := signedOf(s)
	if err != nil {
		return false
	}
	if first, err := lock.DecodeFirst(signed.Statement); err == nil {
		return first.NamesKeyID != [32]byte{}
	}
	t, err := changed(signed)
	return err == nil && t.NamesKeyID != [32]byte{}
}

type sealable interface{ schema() int }

func seal(v sealable) ([]byte, error) {
	body, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(body)
	return json.Marshal(sealedFile{Schema: v.schema(), SHA256: protocol.EncodeBase64URL(sum[:]), Content: body})
}

func unseal[T sealable](b []byte) (T, error) {
	var none, v T
	var f sealedFile
	if err := strictJSON(b, &f); err != nil {
		return none, err
	}
	if f.Schema < FileSchema || f.Schema > RosterSchema {
		return none, fmt.Errorf("written in format %d, and this engine reads %d", f.Schema, RosterSchema)
	}
	if err := strictJSON(f.Content, &v); err != nil {
		return none, err
	}
	// One content has one encoding, its hash included, so any other bytes were not written here.
	if again, err := seal(v); err != nil || !bytes.Equal(again, b) {
		return none, errors.New("its checksum is wrong: the file is damaged or was edited")
	}
	return v, nil
}

func strictJSON(b []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return errors.New("not the JSON this engine writes")
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return errors.New("more than one JSON value")
	}
	return nil
}

func hash32(s string) ([32]byte, error) {
	b, err := protocol.DecodeBase64URL(s)
	if err != nil || len(b) != 32 {
		return [32]byte{}, errors.New("not 32 bytes in base64url")
	}
	return [32]byte(b), nil
}

func signedOf(s string) (lock.Signed, error) {
	b, err := protocol.DecodeBase64URL(s)
	if err != nil {
		return lock.Signed{}, err
	}
	return lock.DecodeSigned(b)
}

// built is a chain verified from its first statement to its head.
type built struct {
	state lock.State
	// Of every state so far, by sequence number less one.
	heads  [][32]byte
	roster *heldRoster
}

func (b built) head() [32]byte { return b.heads[len(b.heads)-1] }

// The state is made anew from what the passkeys signed each time: nothing but the lock ID and the
// head is taken on the file's word.
func (c *chain) build() (built, error) {
	id, err := hash32(c.LockID)
	if err != nil {
		return built{}, err
	}
	head, err := hash32(c.Head)
	if err != nil {
		return built{}, err
	}
	genesis, err := protocol.DecodeBase64URL(c.Genesis)
	if err != nil {
		return built{}, err
	}
	first, err := signedOf(c.First)
	if err != nil {
		return built{}, err
	}
	var out built
	run := make([]lock.Signed, 0, len(c.Changes))
	for _, s := range c.Changes {
		signed, err := signedOf(s)
		if err != nil {
			return built{}, err
		}
		t, err := changed(signed)
		if err != nil {
			return built{}, err
		}
		run, out.heads = append(run, signed), append(out.heads, t.Prev)
	}
	out.heads = append(out.heads, head)
	out.state, err = lock.Start(id, first, genesis, run, head)
	return out, err
}

func changed(s lock.Signed) (lock.Trust, error) {
	if c, err := lock.DecodeChangeWithPass(s.Statement); err == nil {
		return c.Change.Trust, nil
	}
	c, err := lock.DecodeChange(s.Statement)
	return c.Trust, err
}

// endShares goes with a new secret, once SecretEpoch is its epoch. The roster goes with them, its sequence
// too: a stolen passkey may have signed the highest there is, and its removal must undo that.
func (c *content) endShares() { c.Shares, c.SharesFrom, c.Roster = nil, c.SecretEpoch, "" }

func (c *content) end(id string) {
	if !slices.Contains(c.Ended, id) {
		c.Ended = append(c.Ended, id)
	}
}

// For tests alone: what a read of the lock file fails with.
var unread func() error

func readLock(d *devstate.Dir) ([]byte, error) {
	if unread != nil {
		if err := unread(); err != nil {
			return nil, err
		}
	}
	return d.ReadFile(File, maxFile)
}

// The file, or none if this machine never had one. Everything else is an error: a file lost,
// unreadable or not its own is no reason to admit anybody.
func read(d *devstate.Dir, account string) (c content, b built, marked bool, err error) {
	_, merr := d.ReadFile(markerFile, 64)
	marked = !errors.Is(merr, devstate.ErrNotExist)
	raw, err := readLock(d)
	if errors.Is(err, devstate.ErrNotExist) && !marked {
		return content{}, built{}, false, nil
	}
	if errors.Is(err, devstate.ErrNotExist) {
		return content{}, built{}, true, errors.New("it is gone, and this machine had one")
	}
	if err != nil {
		return content{}, built{}, marked, err
	}
	if c, err = unseal[content](raw); err != nil {
		return content{}, built{}, marked, err
	}
	if c.Chain == nil {
		return c, built{}, marked, nil
	}
	if b, err = c.Chain.build(); err != nil {
		return content{}, built{}, marked, fmt.Errorf("its chain does not verify: %w", err)
	}
	if b.state.Trust().AccountID != account {
		return content{}, built{}, marked, errors.New("it is another account's")
	}
	if b.roster, err = rosterIn(c.Roster, b.state); err != nil {
		return content{}, built{}, marked, fmt.Errorf("its list of machines: %w", err)
	}
	return c, b, marked, nil
}

func write(d *devstate.Dir, c content) error {
	b, err := seal(c)
	if err != nil {
		return err
	}
	return d.WriteFile(File, b)
}

func mark(d *devstate.Dir) error { return d.WriteFile(markerFile, []byte("1\n")) }

// One writer at a time: lem lock off runs beside the engine.
func guarded(d *devstate.Dir, f func() error) error {
	g, err := os.OpenFile(d.Path()+"/"+guardFile, os.O_CREATE|os.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return errors.Join(errWrite, err)
	}
	defer g.Close()
	for {
		if err = unix.Flock(int(g.Fd()), unix.LOCK_EX); !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return errors.Join(errWrite, err)
	}
	return f()
}

// passing is a read that failed for want of something other than a good file, so it says nothing
// about the file.
func passing(err error) bool {
	return errors.Is(err, unix.EMFILE) || errors.Is(err, unix.ENFILE) || errors.Is(err, unix.ENOMEM)
}

// The secret at or past the epoch the file asks for.
func secretFrom(d *devstate.Dir, least uint32) (protocol.MachineSecret, uint32, error) {
	s, epoch, err := d.MachineSecret()
	if err == nil && epoch < least {
		return d.NewMachineSecret(least)
	}
	return s, epoch, err
}
