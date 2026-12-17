// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package serve

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

// Only the product's own static files are compressed: the same bytes for whoever asks. A page or
// an answer of the API never is, since the length of a compressed body that holds a secret beside
// something a stranger chose tells of the secret.
var gzipExt = map[string]bool{".js": true, ".css": true, ".svg": true}

// Below this a compressed file saves no packet.
const gzipLeast = 1 << 10

// zipped is b compressed, nil where that is not for this file or does not pay.
func zipped(name string, b []byte) []byte {
	if !gzipExt[path.Ext(name)] || len(b) < gzipLeast {
		return nil
	}
	var out bytes.Buffer
	z, _ := gzip.NewWriterLevel(&out, gzip.BestCompression) // a level it has: cannot fail
	_, _ = z.Write(b)
	_ = z.Close()
	if out.Len() >= len(b) {
		return nil
	}
	return out.Bytes()
}

// takesGzip says whether the request names gzip without refusing it.
func takesGzip(r *http.Request) bool {
	for _, c := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		name, weight, weighed := strings.Cut(c, ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if !weighed {
			return true
		}
		q, err := strconv.ParseFloat(strings.TrimPrefix(strings.ToLower(strings.TrimSpace(weight)), "q="), 64)
		return err == nil && q > 0
	}
	return false
}

// A packed file of the dashboard's, as it was on disk when it was compressed.
type packed struct {
	mod  time.Time
	size int64
	b    []byte
}

// asset is the dashboard's file b compressed, done once while the file stays as it is.
func (s *Server) asset(name string, mod time.Time, b []byte) []byte {
	if v, ok := s.assets.Load(name); ok {
		if p := v.(packed); p.mod.Equal(mod) && p.size == int64(len(b)) {
			return p.b
		}
	}
	z := zipped(name, b)
	s.assets.Store(name, packed{mod: mod, size: int64(len(b)), b: z})
	return z
}
