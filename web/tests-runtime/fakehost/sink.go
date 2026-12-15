// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// After "sink" a terminal stream's input is neither echoed nor logged: megabytes of it would
// weigh on every later read of the stdin log. It is counted and hashed, which is enough to say
// whether exactly the bytes sent arrived, in order.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash"
	"net/http"
	"sync"
)

type sinkSum struct {
	bytes   int
	frames  int
	largest int
	sum     hash.Hash
}

var (
	sinkMu  sync.Mutex
	sinkAll = map[string]*sinkSum{}
)

func sinkReset(res string) {
	sinkMu.Lock()
	defer sinkMu.Unlock()
	sinkAll[res] = &sinkSum{sum: sha256.New()}
}

func sinkTake(res string, in []byte) {
	sinkMu.Lock()
	defer sinkMu.Unlock()
	k := sinkAll[res]
	if k == nil {
		return
	}
	k.bytes += len(in)
	k.frames++
	k.largest = max(k.largest, len(in))
	k.sum.Write(in)
}

func sinkAPI(w http.ResponseWriter, r *http.Request) {
	sinkMu.Lock()
	defer sinkMu.Unlock()
	k := sinkAll[r.URL.Query().Get("terminal")]
	if k == nil {
		http.Error(w, "no sink for that terminal", http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"bytes": k.bytes, "frames": k.frames, "largest": k.largest, "sha256": hex.EncodeToString(k.sum.Sum(nil)),
	})
}
