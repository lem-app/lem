// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
)

// The operations already run, by the account and the document's key, each until no copy of it can
// be taken any more. Kept on disk, for a relay can hold a request over a restart.
type used struct {
	Keys map[string]uint64 `json:"keys"`
	// The latest end forgotten. Nothing that ends by then runs, whatever a clock set back says.
	Floor uint64 `json:"floor"`
}

func (used) schema() int { return FileSchema }

// Many times what one person's browsers can ask in the ten minutes a key is kept.
const maxUsed = 8192

var errFull = errors.New("too many operations at once")

func readUsed(d *devstate.Dir) (used, error) {
	b, err := d.ReadFile(usedFile, 8<<20)
	if err != nil {
		return used{}, err
	}
	return unseal[used](b)
}

func (u used) write(d *devstate.Dir) error {
	b, err := seal(u)
	if err != nil {
		return err
	}
	return d.WriteFile(usedFile, b)
}

// take returns the list with the key in it, or that it was there.
func (u used) take(key string, notAfter uint64, now time.Time) (next used, before bool, err error) {
	if _, ok := u.Keys[key]; ok {
		return u, true, nil
	}
	next = used{Keys: make(map[string]uint64, len(u.Keys)+1), Floor: u.Floor}
	for k, end := range u.Keys {
		if now.After(time.UnixMilli(int64(end)).Add(protocol.ClockTolerance)) {
			next.Floor = max(next.Floor, end)
			continue
		}
		next.Keys[k] = end
	}
	if notAfter <= next.Floor {
		return u, true, nil
	}
	if len(next.Keys) >= maxUsed {
		return u, false, errFull
	}
	next.Keys[key] = notAfter
	return next, false, nil
}
